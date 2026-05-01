import {
    address,
    airdropFactory,
    appendTransactionMessageInstructions,
    assertIsSendableTransaction,
    assertIsTransactionWithBlockhashLifetime,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    generateKeyPairSigner,
    getSignatureFromTransaction,
    isSome,
    lamports,
    none,
    pipe,
    sendAndConfirmTransactionFactory,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
    some,
    type Address,
    type Instruction,
    type KeyPairSigner,
    type Rpc,
    type RpcSubscriptions,
    type SolanaRpcApi,
    type SolanaRpcSubscriptionsApi,
    type TransactionSigner,
} from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
import {
    AeCiphertext,
    AeKey,
    ElGamalKeypair,
    ElGamalSecretKey,
} from '@solana/zk-sdk/node';
import {
    deriveAeKeyForAddress,
    deriveElGamalKeypairForAddress,
    extension,
    fetchToken,
    findAssociatedTokenPda,
    getApplyConfidentialPendingBalanceInstructionFromToken,
    getConfidentialDepositInstruction,
    getConfidentialTransferInstructions,
    getConfidentialWithdrawInstructions,
    getCreateConfidentialTransferAccountInstructions,
    getInitializeMintInstruction,
    getMintSize,
    getMintToInstruction,
    getPostInitializeInstructionsForMintExtensions,
    getPreInitializeInstructionsForMintExtensions,
    isExtension,
    TOKEN_2022_PROGRAM_ADDRESS,
    type ConfidentialTransferInstructionPlan,
    type ConfidentialTransferZkClient,
    type Token,
} from '@solana-program/token-2022';
import * as zkSdk from '@solana/zk-sdk/node';

const zk = zkSdk as unknown as ConfidentialTransferZkClient;

const rpc: Rpc<SolanaRpcApi> = createSolanaRpc('http://127.0.0.1:8899');
const rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi> = createSolanaRpcSubscriptions('ws://127.0.0.1:8900');
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
const airdrop = airdropFactory({ rpc, rpcSubscriptions });

const DECIMALS = 0;
const ALICE_INITIAL_DEPOSIT = 1_000n;
const TRANSFER_AMOUNT = 250n;
const BOB_WITHDRAW_AMOUNT = 100n;

async function generateFundedSigner(sol = 5n): Promise<KeyPairSigner> {
    const signer = await generateKeyPairSigner();
    await airdrop({
        recipientAddress: signer.address,
        lamports: lamports(sol * 1_000_000_000n),
        commitment: 'confirmed',
    });
    return signer;
}

async function send(payer: TransactionSigner, instructions: Instruction[]): Promise<void> {
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const tx = await pipe(
        createTransactionMessage({ version: 0 }),
        m => setTransactionMessageFeePayerSigner(payer, m),
        m => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        m => appendTransactionMessageInstructions(instructions, m),
        m => signTransactionMessageWithSigners(m),
    );
    assertIsSendableTransaction(tx);
    assertIsTransactionWithBlockhashLifetime(tx);
    await sendAndConfirm(tx, { commitment: 'confirmed' });
    getSignatureFromTransaction(tx);
}

async function sendPlan(payer: TransactionSigner, plan: ConfidentialTransferInstructionPlan): Promise<void> {
    for (const tx of plan.setupInstructions) {
        await send(payer, tx);
    }
    await send(payer, plan.instructions);
    for (const tx of plan.cleanupInstructions) {
        await send(payer, tx);
    }
}

async function createConfidentialMint(payer: TransactionSigner, mintAuthority: TransactionSigner): Promise<Address> {
    const mint = await generateKeyPairSigner();
    const confidentialTransferExt = extension('ConfidentialTransferMint', {
        authority: some(mintAuthority.address),
        autoApproveNewAccounts: true,
        auditorElgamalPubkey: none(),
    });
    const space = getMintSize([confidentialTransferExt]);
    const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
    await send(payer, [
        getCreateAccountInstruction({
            payer,
            newAccount: mint,
            lamports: rent,
            space,
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
        }),
        ...getPreInitializeInstructionsForMintExtensions(mint.address, [confidentialTransferExt]),
        getInitializeMintInstruction({
            mint: mint.address,
            decimals: DECIMALS,
            mintAuthority: mintAuthority.address,
        }),
        ...getPostInitializeInstructionsForMintExtensions(mint.address, mintAuthority, [confidentialTransferExt]),
    ]);
    return mint.address;
}

function getConfidentialAccountExtension(token: Token) {
    if (!isSome(token.extensions)) {
        throw new Error('Token account is missing extensions.');
    }
    const ext = token.extensions.value.find(candidate => isExtension('ConfidentialTransferAccount', candidate));
    if (!ext || ext.__kind !== 'ConfidentialTransferAccount') {
        throw new Error('Token account is missing the ConfidentialTransferAccount extension.');
    }
    return ext;
}

function decryptAvailableBalance(token: Token, aesKey: AeKey): bigint {
    const ext = getConfidentialAccountExtension(token);
    const ciphertext = AeCiphertext.fromBytes(new Uint8Array(ext.decryptableAvailableBalance));
    if (!ciphertext) {
        throw new Error('Failed to deserialize available balance ciphertext.');
    }
    return aesKey.decrypt(ciphertext);
}

async function deriveWasmKeys(signer: KeyPairSigner, tokenAddress: Address) {
    const [derivedElGamal, derivedAesBytes] = await Promise.all([
        deriveElGamalKeypairForAddress({ signer, zk, seedAddress: tokenAddress }),
        deriveAeKeyForAddress({ signer, zk, seedAddress: tokenAddress }),
    ]);
    const elgamalKeypair = ElGamalKeypair.fromSecretKey(ElGamalSecretKey.fromBytes(derivedElGamal.secretKey));
    const aesKey = AeKey.fromBytes(derivedAesBytes);
    return { derivedElGamal, elgamalKeypair, aesKey };
}

async function setUpHolder(payer: TransactionSigner, owner: KeyPairSigner, mint: Address) {
    const [tokenAddress] = await findAssociatedTokenPda({
        owner: owner.address,
        tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
        mint,
    });
    const keys = await deriveWasmKeys(owner, tokenAddress);

    const createInstructions = await getCreateConfidentialTransferAccountInstructions({
        payer,
        owner,
        mint,
        zk,
        elgamalKeypair: keys.elgamalKeypair,
        aesKey: keys.aesKey,
    });
    await send(payer, createInstructions);

    return { tokenAddress, ...keys };
}

async function main() {
    console.log('Generating signers...');
    const [payer, mintAuthority, alice, bob] = await Promise.all([
        generateFundedSigner(),
        generateFundedSigner(),
        generateFundedSigner(),
        generateFundedSigner(),
    ]);
    console.log(`  payer:         ${payer.address}`);
    console.log(`  mintAuthority: ${mintAuthority.address}`);
    console.log(`  alice:         ${alice.address}`);
    console.log(`  bob:           ${bob.address}`);

    console.log('\nCreating Token-2022 mint with confidential-transfer extension...');
    const mint = await createConfidentialMint(payer, mintAuthority);
    console.log(`  mint: ${mint}`);

    console.log("\nSetting up Alice's confidential transfer account (4 instructions in one tx)...");
    const aliceAccount = await setUpHolder(payer, alice, mint);
    console.log(`  alice ATA:     ${aliceAccount.tokenAddress}`);
    console.log(`  alice ElGamal: ${aliceAccount.derivedElGamal.elgamalPubkey}`);

    console.log("\nSetting up Bob's confidential transfer account...");
    const bobAccount = await setUpHolder(payer, bob, mint);
    console.log(`  bob ATA:     ${bobAccount.tokenAddress}`);
    console.log(`  bob ElGamal: ${bobAccount.derivedElGamal.elgamalPubkey}`);

    console.log(`\nMinting ${ALICE_INITIAL_DEPOSIT} non-confidential tokens to Alice...`);
    await send(payer, [
        getMintToInstruction({
            mint,
            token: aliceAccount.tokenAddress,
            mintAuthority,
            amount: ALICE_INITIAL_DEPOSIT,
        }),
    ]);

    console.log('\nDepositing all of Alice\'s tokens into her confidential pending balance...');
    await send(payer, [
        getConfidentialDepositInstruction({
            token: aliceAccount.tokenAddress,
            mint,
            authority: alice,
            amount: ALICE_INITIAL_DEPOSIT,
            decimals: DECIMALS,
        }),
    ]);

    console.log('\nApplying Alice\'s pending balance into her available balance...');
    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        await send(alice, [
            getApplyConfidentialPendingBalanceInstructionFromToken({
                token: aliceAccount.tokenAddress,
                tokenAccount: aliceTokenAccount.data,
                authority: alice,
                zk,
                elgamalSecretKey: aliceAccount.elgamalKeypair.secret(),
                aesKey: aliceAccount.aesKey,
            }),
        ]);
    }

    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        const balance = decryptAvailableBalance(aliceTokenAccount.data, aliceAccount.aesKey);
        console.log(`  alice available (encrypted; decrypted locally): ${balance}`);
    }

    console.log(`\nConfidentially transferring ${TRANSFER_AMOUNT} from Alice to Bob...`);
    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const plan = await getConfidentialTransferInstructions({
            sourceToken: aliceAccount.tokenAddress,
            mint,
            destinationToken: bobAccount.tokenAddress,
            sourceTokenAccount: aliceTokenAccount.data,
            destinationTokenAccount: bobTokenAccount.data,
            authority: alice,
            amount: TRANSFER_AMOUNT,
            zk,
            sourceElgamalKeypair: aliceAccount.elgamalKeypair,
            aesKey: aliceAccount.aesKey,
            proofMode: 'context-state',
            payer,
            rpc,
        });
        await sendPlan(payer, plan);
    }

    console.log('\nApplying Bob\'s pending balance...');
    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        await send(bob, [
            getApplyConfidentialPendingBalanceInstructionFromToken({
                token: bobAccount.tokenAddress,
                tokenAccount: bobTokenAccount.data,
                authority: bob,
                zk,
                elgamalSecretKey: bobAccount.elgamalKeypair.secret(),
                aesKey: bobAccount.aesKey,
            }),
        ]);
    }

    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        console.log(`  alice available: ${decryptAvailableBalance(aliceTokenAccount.data, aliceAccount.aesKey)}`);
        console.log(`  bob available:   ${decryptAvailableBalance(bobTokenAccount.data, bobAccount.aesKey)}`);
    }

    console.log(`\nWithdrawing ${BOB_WITHDRAW_AMOUNT} from Bob's confidential balance back to non-confidential...`);
    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const plan = await getConfidentialWithdrawInstructions({
            token: bobAccount.tokenAddress,
            mint,
            tokenAccount: bobTokenAccount.data,
            authority: bob,
            amount: BOB_WITHDRAW_AMOUNT,
            decimals: DECIMALS,
            zk,
            elgamalKeypair: bobAccount.elgamalKeypair,
            aesKey: bobAccount.aesKey,
            proofMode: 'context-state',
            payer,
            rpc,
        });
        await sendPlan(payer, plan);
    }

    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const ext = getConfidentialAccountExtension(bobTokenAccount.data);
        const confidentialAvailable = decryptAvailableBalance(bobTokenAccount.data, bobAccount.aesKey);
        const nonConfidential = bobTokenAccount.data.amount;
        console.log(`  bob confidential available: ${confidentialAvailable}`);
        console.log(`  bob non-confidential:       ${nonConfidential}`);
        // Suppress unused-var warning while still showing how to read the extension.
        void ext;
    }

    console.log('\nDone.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});

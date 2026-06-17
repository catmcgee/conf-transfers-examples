import {
    airdropFactory,
    appendTransactionMessageInstructions,
    assertIsSendableTransaction,
    assertIsTransactionWithBlockhashLifetime,
    createSignableMessage,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    generateKeyPairSigner,
    getAddressDecoder,
    getAddressEncoder,
    getSignatureFromTransaction,
    getTupleEncoder,
    isSequentialInstructionPlan,
    isSingleInstructionPlan,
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
    type InstructionPlan,
    type KeyPairSigner,
    type Rpc,
    type RpcSubscriptions,
    type SolanaRpcApi,
    type SolanaRpcSubscriptionsApi,
    type TransactionSigner,
} from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
import { AeCiphertext, AeKey, ConfidentialKeys, ElGamalCiphertext, ElGamalKeypair } from '@solana/zk-sdk/bundler';
import {
    extension,
    fetchMint,
    fetchToken,
    findAssociatedTokenPda,
    getConfidentialDepositInstruction,
    getInitializeMintInstruction,
    getMintSize,
    getMintToInstruction,
    getPostInitializeInstructionsForMintExtensions,
    getPreInitializeInstructionsForMintExtensions,
    isExtension,
    TOKEN_2022_PROGRAM_ADDRESS,
    type ExtensionArgs,
    type Token,
} from '@solana-program/token-2022';
import {
    getApplyConfidentialPendingBalanceInstructionFromToken,
    getConfidentialTransferWithFeeInstructionPlan,
    getConfidentialWithdrawInstructionPlan,
    getCreateConfidentialTransferAccountInstructionPlan,
} from '@solana-program/token-2022/confidential';

const rpc: Rpc<SolanaRpcApi> = createSolanaRpc('http://127.0.0.1:8899');
const rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi> =
    createSolanaRpcSubscriptions('ws://127.0.0.1:8900');
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
const airdrop = airdropFactory({ rpc, rpcSubscriptions });

const DECIMALS = 0;
const ALICE_INITIAL_DEPOSIT = 1_000n;
const TRANSFER_AMOUNT = 200n;
const TRANSFER_FEE_BASIS_POINTS = 150;
const TRANSFER_FEE_MAXIMUM_FEE = 1_000_000_000n;
const EXPECTED_TRANSFER_FEE = 3n;
const EXPECTED_BOB_NET_TRANSFER = TRANSFER_AMOUNT - EXPECTED_TRANSFER_FEE;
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

async function send(payer: TransactionSigner, instructions: readonly Instruction[]): Promise<void> {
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

/**
 * Recursively executes a Kit `InstructionPlan`. Non-divisible sequential
 * plans get flattened into a single transaction; divisible sequential and
 * parallel plans walk their children, each in its own transaction.
 */
async function sendInstructionPlan(payer: TransactionSigner, plan: InstructionPlan): Promise<void> {
    if (isSingleInstructionPlan(plan)) {
        await send(payer, [plan.instruction]);
        return;
    }
    if (isSequentialInstructionPlan(plan)) {
        if (plan.divisible === false) {
            await send(payer, flattenPlan(plan));
            return;
        }
        for (const child of plan.plans) {
            await sendInstructionPlan(payer, child);
        }
        return;
    }
    if (plan.kind === 'parallel') {
        for (const child of plan.plans) {
            await sendInstructionPlan(payer, child);
        }
        return;
    }
    throw new Error(`Unsupported instruction-plan kind: ${plan.kind}`);
}

function flattenPlan(plan: InstructionPlan): Instruction[] {
    if (isSingleInstructionPlan(plan)) {
        return [plan.instruction];
    }
    if (plan.kind === 'messagePacker') {
        throw new Error('messagePacker instruction plans are not supported in this example.');
    }
    return plan.plans.flatMap(child => flattenPlan(child));
}

function elgamalPubkeyAsAddress(keypair: ElGamalKeypair): Address {
    return getAddressDecoder().decode(new Uint8Array(keypair.pubkey().toBytes()));
}

async function createConfidentialTransferFeeMint(
    payer: TransactionSigner,
    mintAuthority: TransactionSigner,
    withdrawWithheldAuthorityElGamalKeypair: ElGamalKeypair,
): Promise<Address> {
    const mint = await generateKeyPairSigner();
    const mintExtensions: ExtensionArgs[] = [
        extension('TransferFeeConfig', {
            transferFeeConfigAuthority: mintAuthority.address,
            withdrawWithheldAuthority: mintAuthority.address,
            withheldAmount: 0n,
            olderTransferFee: {
                epoch: 0n,
                maximumFee: TRANSFER_FEE_MAXIMUM_FEE,
                transferFeeBasisPoints: TRANSFER_FEE_BASIS_POINTS,
            },
            newerTransferFee: {
                epoch: 0n,
                maximumFee: TRANSFER_FEE_MAXIMUM_FEE,
                transferFeeBasisPoints: TRANSFER_FEE_BASIS_POINTS,
            },
        }),
        extension('ConfidentialTransferMint', {
            authority: some(mintAuthority.address),
            autoApproveNewAccounts: true,
            auditorElgamalPubkey: none(),
        }),
        extension('ConfidentialTransferFee', {
            authority: some(mintAuthority.address),
            elgamalPubkey: elgamalPubkeyAsAddress(withdrawWithheldAuthorityElGamalKeypair),
            harvestToMintEnabled: true,
            withheldAmount: new Uint8Array(64).fill(0),
        }),
    ];
    const space = getMintSize(mintExtensions);
    const rentLamports = await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
    await send(payer, [
        getCreateAccountInstruction({
            payer,
            newAccount: mint,
            lamports: rentLamports,
            space,
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
        }),
        ...getPreInitializeInstructionsForMintExtensions(mint.address, mintExtensions),
        getInitializeMintInstruction({
            mint: mint.address,
            decimals: DECIMALS,
            mintAuthority: mintAuthority.address,
        }),
        ...getPostInitializeInstructionsForMintExtensions(mint.address, mintAuthority, mintExtensions),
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

function getConfidentialTransferFeeAmountExtension(token: Token) {
    if (!isSome(token.extensions)) {
        throw new Error('Token account is missing extensions.');
    }
    const ext = token.extensions.value.find(candidate => isExtension('ConfidentialTransferFeeAmount', candidate));
    if (!ext || ext.__kind !== 'ConfidentialTransferFeeAmount') {
        throw new Error('Token account is missing the ConfidentialTransferFeeAmount extension.');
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

function decryptWithheldAmount(token: Token, withdrawWithheldAuthorityElGamalKeypair: ElGamalKeypair): bigint {
    const ext = getConfidentialTransferFeeAmountExtension(token);
    const ciphertext = ElGamalCiphertext.fromBytes(new Uint8Array(ext.withheldAmount));
    if (!ciphertext) {
        throw new Error('Failed to deserialize withheld fee ciphertext.');
    }
    return withdrawWithheldAuthorityElGamalKeypair.secret().decrypt(ciphertext);
}

async function signDerivationMessage(signer: KeyPairSigner, message: Uint8Array): Promise<Uint8Array> {
    const [signatures] = await signer.signMessages([createSignableMessage(message)]);
    const signature = signatures?.[signer.address];
    if (signature == null) {
        throw new Error(`Signer ${signer.address} did not return a signature`);
    }
    return new Uint8Array(signature);
}

function ownerMintSeed(owner: Address, mint: Address): Uint8Array {
    return new Uint8Array(getTupleEncoder([getAddressEncoder(), getAddressEncoder()]).encode([owner, mint]));
}

async function deriveWasmKeysForOwnerMint(signer: KeyPairSigner, mint: Address) {
    const publicSeed = ownerMintSeed(signer.address, mint);
    const signature = await signDerivationMessage(signer, ConfidentialKeys.signerMessage(publicSeed));
    const confidentialKeys = ConfidentialKeys.fromSignature(signature);
    const elgamalKeypair = confidentialKeys.elgamal();
    const aesKey = confidentialKeys.ae();
    const derivedElGamal = {
        elgamalPubkey: getAddressDecoder().decode(new Uint8Array(elgamalKeypair.pubkey().toBytes())),
        secretKey: new Uint8Array(elgamalKeypair.secret().toBytes()),
    };
    return { derivedElGamal, elgamalKeypair, aesKey };
}

async function setUpHolder(payer: TransactionSigner, owner: KeyPairSigner, mint: Address) {
    const [tokenAddress] = await findAssociatedTokenPda({
        owner: owner.address,
        tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
        mint,
    });
    const keys = await deriveWasmKeysForOwnerMint(owner, mint);

    const createPlan = await getCreateConfidentialTransferAccountInstructionPlan({
        payer,
        owner,
        mint,
        rpc,
        elgamalKeypair: keys.elgamalKeypair,
        aesKey: keys.aesKey,
        includeConfidentialTransferFeeAmount: true,
    });
    await sendInstructionPlan(payer, createPlan);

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
    const withdrawWithheldAuthorityElGamalKeypair = new ElGamalKeypair();
    console.log(`  payer:         ${payer.address}`);
    console.log(`  mintAuthority: ${mintAuthority.address}`);
    console.log(`  alice:         ${alice.address}`);
    console.log(`  bob:           ${bob.address}`);

    console.log('\nCreating Token-2022 mint with confidential-transfer and fee extensions...');
    const mint = await createConfidentialTransferFeeMint(
        payer,
        mintAuthority,
        withdrawWithheldAuthorityElGamalKeypair,
    );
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

    console.log("\nDepositing all of Alice's tokens into her confidential pending balance...");
    await send(payer, [
        getConfidentialDepositInstruction({
            token: aliceAccount.tokenAddress,
            mint,
            authority: alice,
            amount: ALICE_INITIAL_DEPOSIT,
            decimals: DECIMALS,
        }),
    ]);

    console.log("\nApplying Alice's pending balance into her available balance...");
    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        await send(alice, [
            getApplyConfidentialPendingBalanceInstructionFromToken({
                token: aliceAccount.tokenAddress,
                tokenAccount: aliceTokenAccount.data,
                authority: alice,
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

    console.log(
        `\nConfidentially transferring ${TRANSFER_AMOUNT} from Alice to Bob with a ${TRANSFER_FEE_BASIS_POINTS / 100}% fee...`,
    );
    {
        const [{ data: aliceTokenAccount }, { data: bobTokenAccount }, { data: mintAccount }, epochInfo] =
            await Promise.all([
                fetchToken(rpc, aliceAccount.tokenAddress),
                fetchToken(rpc, bobAccount.tokenAddress),
                fetchMint(rpc, mint),
                rpc.getEpochInfo().send(),
            ]);
        const transferPlan = await getConfidentialTransferWithFeeInstructionPlan({
            sourceToken: aliceAccount.tokenAddress,
            mint,
            destinationToken: bobAccount.tokenAddress,
            sourceTokenAccount: aliceTokenAccount,
            destinationTokenAccount: bobTokenAccount,
            mintAccount,
            currentEpoch: epochInfo.epoch,
            authority: alice,
            amount: TRANSFER_AMOUNT,
            sourceElgamalKeypair: aliceAccount.elgamalKeypair,
            aesKey: aliceAccount.aesKey,
            proofMode: 'context-state',
            payer,
            rpc,
        });
        await sendInstructionPlan(payer, transferPlan);
    }

    console.log("\nApplying Bob's pending balance...");
    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        await send(bob, [
            getApplyConfidentialPendingBalanceInstructionFromToken({
                token: bobAccount.tokenAddress,
                tokenAccount: bobTokenAccount.data,
                authority: bob,
                elgamalSecretKey: bobAccount.elgamalKeypair.secret(),
                aesKey: bobAccount.aesKey,
            }),
        ]);
    }

    {
        const aliceTokenAccount = await fetchToken(rpc, aliceAccount.tokenAddress);
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const aliceAvailable = decryptAvailableBalance(aliceTokenAccount.data, aliceAccount.aesKey);
        const bobAvailable = decryptAvailableBalance(bobTokenAccount.data, bobAccount.aesKey);
        const bobWithheldFee = decryptWithheldAmount(
            bobTokenAccount.data,
            withdrawWithheldAuthorityElGamalKeypair,
        );
        console.log(`  alice available:          ${aliceAvailable}`);
        console.log(`  bob available net amount: ${bobAvailable}`);
        console.log(`  bob withheld fee:         ${bobWithheldFee}`);
        if (aliceAvailable !== ALICE_INITIAL_DEPOSIT - TRANSFER_AMOUNT) {
            throw new Error(`Unexpected Alice balance: ${aliceAvailable}`);
        }
        if (bobAvailable !== EXPECTED_BOB_NET_TRANSFER) {
            throw new Error(`Unexpected Bob net balance: ${bobAvailable}`);
        }
        if (bobWithheldFee !== EXPECTED_TRANSFER_FEE) {
            throw new Error(`Unexpected withheld fee: ${bobWithheldFee}`);
        }
    }

    console.log(`\nWithdrawing ${BOB_WITHDRAW_AMOUNT} from Bob's confidential balance back to non-confidential...`);
    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const withdrawPlan = await getConfidentialWithdrawInstructionPlan({
            token: bobAccount.tokenAddress,
            mint,
            tokenAccount: bobTokenAccount.data,
            authority: bob,
            amount: BOB_WITHDRAW_AMOUNT,
            decimals: DECIMALS,
            elgamalKeypair: bobAccount.elgamalKeypair,
            aesKey: bobAccount.aesKey,
            proofMode: 'context-state',
            payer,
            rpc,
        });
        await sendInstructionPlan(payer, withdrawPlan);
    }

    {
        const bobTokenAccount = await fetchToken(rpc, bobAccount.tokenAddress);
        const confidentialAvailable = decryptAvailableBalance(bobTokenAccount.data, bobAccount.aesKey);
        const nonConfidential = bobTokenAccount.data.amount;
        console.log(`  bob confidential available: ${confidentialAvailable}`);
        console.log(`  bob non-confidential:       ${nonConfidential}`);
        if (confidentialAvailable !== EXPECTED_BOB_NET_TRANSFER - BOB_WITHDRAW_AMOUNT) {
            throw new Error(`Unexpected final Bob confidential balance: ${confidentialAvailable}`);
        }
        if (nonConfidential !== BOB_WITHDRAW_AMOUNT) {
            throw new Error(`Unexpected final Bob public balance: ${nonConfidential}`);
        }
    }

    console.log('\nDone.');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});

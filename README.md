# Helius Privacy confidential transfer-with-fee example

End-to-end JavaScript example for the Helius Privacy browser flow, exercising the Token-2022 confidential-transfer-with-fee helper from a local [`catmcgee/token-2022`](https://github.com/catmcgee/token-2022) checkout.

The example walks through the full happy path:

1. Create a Token-2022 mint with confidential-transfer, transfer-fee, and confidential-transfer-fee extensions.
2. Derive ElGamal/AES keys for Alice and Bob from their `KeyPairSigner`s.
3. Set up confidential-transfer accounts for both holders, including confidential fee amount account space.
4. Mint non-confidential tokens to Alice and deposit them into her confidential pending balance.
5. Apply Alice's pending balance to her available balance.
6. Confidentially transfer from Alice to Bob with a 1.5% fee using `getConfidentialTransferWithFeeInstructionPlan`.
7. Apply Bob's pending balance.
8. Decrypt and assert Bob's withheld fee amount.
9. Withdraw part of Bob's confidential balance back to non-confidential.

## Expected output

```
Generating signers...
Creating Token-2022 mint with confidential-transfer and fee extensions...
Setting up Alice's confidential transfer account (4 instructions in one tx)...
Setting up Bob's confidential transfer account...
Minting 1000 non-confidential tokens to Alice...
Depositing all of Alice's tokens into her confidential pending balance...
Applying Alice's pending balance into her available balance...
  alice available (encrypted; decrypted locally): 1000
Confidentially transferring 200 from Alice to Bob with a 1.5% fee...
Applying Bob's pending balance...
  alice available:          800
  bob available net amount: 197
  bob withheld fee:         3
Withdrawing 100 from Bob's confidential balance back to non-confidential...
  bob confidential available: 97
  bob non-confidential:       100
Done.
```

## Prerequisites

- Node.js 22+, `pnpm`
- **Agave 4.0.0-rc.0 or later.** The new `@solana/zk-sdk@0.4.2` uses domain-separation tags introduced after PR #381 of `solana-program/zk-elgamal-proof`. The native ZK ElGamal Proof program shipped with older runtimes (e.g. `solana-cli 2.3.x`) does not match and proof verification will fail with `SigmaProof(PubkeyValidity, AlgebraicRelation)`. Install with:
  ```sh
  agave-install init v4.0.0-rc.0
  ```
- **A Token-2022 program built with the `zk-ops` feature.** The Token-2022 program bundled with `solana-test-validator` does not enable `zk-ops`, so deposit/transfer/withdraw return `InvalidInstructionData`. Build the local Token-2022 checkout and load it explicitly (see below).
- **The SPL Record program loaded in the validator.** The with-fee helper stages large proof bytes in temporary record accounts before verifying them into ZK context-state accounts.
- Sibling checkouts on the expected local branches:
  ```
  ~/somewhere/
    conf-transfers-examples/   # this repo, catmcgee/confidential-transfer-with-fee-example
    token-2022/                # catmcgee/confidential-transfer-with-fee-helper
    zk-elgamal-proof/          # catmcgee/wasm-pedersen-arithmetic
    record/                    # https://github.com/solana-program/record
  ```

## Setup

Build the local JS clients and SBF programs once:

```sh
cd ../zk-elgamal-proof/zk-sdk-wasm-js
pnpm install && pnpm build

cd ../token-2022/clients/js
pnpm install && pnpm build

cd ../..
cargo build-sbf --manifest-path program/Cargo.toml
# produces target/deploy/spl_token_2022.so

cd ../record
cargo build-sbf --manifest-path program/Cargo.toml
# produces target/deploy/spl_record.so
```

Install example deps:

```sh
cd ../conf-transfers-examples
pnpm install
```

## Run

Start a local validator with the custom Token-2022 and Record programs:

```sh
solana-test-validator -r \
  --bpf-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb \
                ../token-2022/target/deploy/spl_token_2022.so \
  --bpf-program recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 \
                ../record/target/deploy/spl_record.so
```

In another terminal:

```sh
pnpm example
```

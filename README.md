# conf-transfers-examples

End-to-end JavaScript example exercising the Token-2022 confidential-transfer helpers from [`catmcgee/token-2022`](https://github.com/catmcgee/token-2022).

The example walks through the full happy path:

1. Create a Token-2022 mint with the confidential-transfer extension.
2. Derive ElGamal/AES keys for Alice and Bob from their `KeyPairSigner`s.
3. Set up confidential-transfer accounts for both holders (4-instruction tx via `getCreateConfidentialTransferAccountInstructions`).
4. Mint non-confidential tokens to Alice and deposit them into her confidential pending balance.
5. Apply Alice's pending balance to her available balance.
6. Confidentially transfer from Alice to Bob (multi-tx instruction plan with proof context-state accounts).
7. Apply Bob's pending balance.
8. Withdraw part of Bob's confidential balance back to non-confidential.

## Expected output

```
Generating signers...
Creating Token-2022 mint with confidential-transfer extension...
Setting up Alice's confidential transfer account (4 instructions in one tx)...
Setting up Bob's confidential transfer account...
Minting 1000 non-confidential tokens to Alice...
Depositing all of Alice's tokens into her confidential pending balance...
Applying Alice's pending balance into her available balance...
  alice available (encrypted; decrypted locally): 1000
Confidentially transferring 250 from Alice to Bob...
Applying Bob's pending balance...
  alice available: 750
  bob available:   250
Withdrawing 100 from Bob's confidential balance back to non-confidential...
  bob confidential available: 150
  bob non-confidential:       100
Done.
```

## Prerequisites

- Node.js 22+, `pnpm`
- **Agave 4.0.0-rc.0 or later.** The new `@solana/zk-sdk@0.4.2` uses domain-separation tags introduced after PR #381 of `solana-program/zk-elgamal-proof`. The native ZK ElGamal Proof program shipped with older runtimes (e.g. `solana-cli 2.3.x`) does not match and proof verification will fail with `SigmaProof(PubkeyValidity, AlgebraicRelation)`. Install with:
  ```sh
  agave-install init v4.0.0-rc.0
  ```
- **A Token-2022 program built with the `zk-ops` feature.** The Token-2022 program bundled with `solana-test-validator` does not enable `zk-ops`, so deposit/transfer/withdraw return `InvalidInstructionData`. Build the version from `catmcgee/token-2022` and load it explicitly (see below).
- The `catmcgee/token-2022` fork cloned as a sibling directory:
  ```
  ~/somewhere/
    conf-transfers-examples/   # this repo
    token-2022/                # https://github.com/catmcgee/token-2022 (main branch)
  ```

## Setup

Build the JS client and the SBF program once:

```sh
cd ../token-2022/clients/js
pnpm install && pnpm build

cd ../..
cargo build-sbf --manifest-path program/Cargo.toml
# produces target/deploy/spl_token_2022.so
```

Install example deps:

```sh
cd ../conf-transfers-examples
pnpm install
```

## Run

Start a local validator with the custom Token-2022 program:

```sh
solana-test-validator -r \
  --bpf-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb \
                ../token-2022/target/deploy/spl_token_2022.so
```

In another terminal:

```sh
pnpm example
```

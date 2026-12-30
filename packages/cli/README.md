# Parsec

The spending limit and the stop button for AI agents on Stellar, inside the account itself.

```bash
npx -y https://parsec-treasury.onrender.com/parsec.tgz try
```

Half a minute, no account, no keys to bring, test money only. The command opens a wallet for an agent on Stellar Testnet. The agent buys something from a small x402 shop on your computer. Then it is robbed twice, you press stop, and it tries to pay once more. Every payment that breaks a rule is signed and sent like any other. The contract refuses it, and each refusal is a failed transaction you can open.

| Command | What it does |
|---|---|
| `try --keep` | The same, and you keep the wallet: `parsec-agent.json` goes into the MCP settings of your own agent, `parsec-owner.json` stops it |
| `stop parsec-owner.json` | Your post-quantum signature stops the wallet |
| `resume parsec-owner.json` | Lets it pay again, within its limits |
| `address <account>` | What one stolen key could take from a `G...` or `C...` account |
| `help` | All commands |

Source, contracts and proofs: https://github.com/bck-stack/parsec

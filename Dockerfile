# Parsec Mission Control: one container serves the API, the built web UI, and the
# offline recovery HTML from a single public URL.
FROM node:22-slim

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY recovery ./recovery
COPY scripts ./scripts
COPY deployments ./deployments
COPY llms.txt skill.md ./

RUN pnpm install --frozen-lockfile

RUN pnpm --filter @parsec/sdk build \
 && pnpm --filter @parsec/api build \
 && pnpm --filter @parsec/web build \
 && node scripts/build-recovery.mjs

ENV NODE_ENV=production
ENV PORT=8787
EXPOSE 8787

# Required at runtime (set as platform secrets, never baked into the image):
#   PARSEC_FEE_PAYER_SECRET      Testnet-only sponsor account secret
#   PARSEC_MPP_ED25519_SEED_HEX  Ed25519 voucher seed matching the deployed channel commitment
CMD ["node", "apps/api/dist/index.js"]

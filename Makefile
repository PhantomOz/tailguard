# Command Line Tools toolchain avoids the Xcode license gate on macOS.
# SBPF v0 is what devnet and LiteSVM accept (anchor 1.2 defaults to v3).
export DEVELOPER_DIR ?= /Library/Developer/CommandLineTools

.PHONY: build test test-risk test-app deploy
build:
	anchor build --arch v0
test: build
	cargo test -p tailguard
test-risk:
	cd risk && pnpm test
test-app:
	cd app && pnpm test
deploy: build
	solana program deploy -u devnet target/deploy/tailguard.so --program-id target/deploy/tailguard-keypair.json

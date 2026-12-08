# Command Line Tools toolchain avoids the Xcode license gate on macOS.
export DEVELOPER_DIR ?= /Library/Developer/CommandLineTools
# anchor resets the active Solana release to the one it pins; devnet deploys need >= 4.x
SOLANA4 ?= $(HOME)/.local/share/solana/install/releases/4.4.2/solana-release/bin/solana

# SBPF versions: LiteSVM and solana-test-validator 3.x load v0; devnet only accepts
# v3 deploys (SIMD-0500), which needs Agave CLI >= 4.x (`agave-install init 4.4.2`).
.PHONY: build build-devnet test test-risk test-app test-all localnet deploy-devnet

build:
	anchor build --arch v0
	cp target/deploy/tailguard.so target/deploy/tailguard-v0.so

build-devnet:
	rm -rf target/sbpf-solana-solana target/sbpfv3-solana-solana
	anchor build --arch v3
	cp target/deploy/tailguard.so target/deploy/tailguard-devnet.so

test: build
	cargo test -p tailguard

test-risk:
	cd risk && pnpm test

test-app:
	cd app && pnpm test

test-all: test test-risk test-app

localnet: build
	solana-test-validator --reset --bpf-program GEAfyc15ubrgNdDvEs8NdE6zbKg41S58yk2LSJ2AUCMo target/deploy/tailguard-v0.so

deploy-devnet: build-devnet
	$(SOLANA4) program deploy -u devnet target/deploy/tailguard-devnet.so --program-id target/deploy/tailguard-keypair.json
	cd keeper && RPC_URL=https://api.devnet.solana.com pnpm bootstrap

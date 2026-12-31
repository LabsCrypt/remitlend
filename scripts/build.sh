#!/bin/bash
set -e

# RemitLend Build Script
# This script builds and optimizes the Soroban smart contracts.

# Navigate to the contracts directory
cd "$(dirname "$0")/../contracts"

echo "Building contracts..."
cargo build --target wasm32-unknown-unknown --release

echo "Contracts built successfully."

# Expand an unmatched glob to nothing instead of the literal pattern, so the
# loops below never hand "*.wasm" itself to the optimizer.
shopt -s nullglob

release_dir="target/wasm32-unknown-unknown/release"
wasm_files=()
for wasm in "$release_dir"/*.wasm; do
    [[ "$wasm" == *.optimized.wasm ]] && continue
    [[ -f "$wasm" ]] || continue
    wasm_files+=("$wasm")
done

if (( ${#wasm_files[@]} == 0 )); then
    echo "ERROR: cargo build produced no .wasm files in contracts/${release_dir}/." >&2
    echo "Check that the contracts build as cdylib crates for the wasm32-unknown-unknown target." >&2
    exit 1
fi

echo "Found ${#wasm_files[@]} contract WASM file(s)."

# Check if stellar/soroban CLI is available for optimization
if command -v stellar &> /dev/null; then
    optimizer=stellar
elif command -v soroban &> /dev/null; then
    optimizer=soroban
else
    echo "WARNING: stellar/soroban CLI not found. Skipping optimization."
    echo "Compiled WASM files are in ${release_dir}/"
    exit 0
fi

echo "Optimizing contracts with ${optimizer} CLI..."
for wasm in "${wasm_files[@]}"; do
    out="${wasm%.wasm}.optimized.wasm"
    echo "Optimizing ${wasm} -> ${out}"
    "$optimizer" contract optimize --wasm "$wasm" --wasm-out "$out"
done

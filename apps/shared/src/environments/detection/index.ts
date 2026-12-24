/**
 * The hub's half of toolchain detection: which agent CLIs exist, and how to read
 * a Node release version. The scan itself runs in the runtime host
 * (`crates/mangostudio-runtime-cold/src/probing/detection/`).
 */

export * from './agent-cli-definitions';
export * from './node-versions';

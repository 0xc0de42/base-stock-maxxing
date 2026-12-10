"use strict";
import path = require("node:path");

/** Load this package's pinned build configuration without changing cwd/network.
 * A conflicting operator-selected config is rejected rather than overwritten.
 * The environment override exists only while Hardhat initializes its context.
 */
function loadHardhat() {
  const configFile = path.resolve(
    __dirname,
    "../../contracts",
    "hardhat.config.js",
  );
  const previous = process.env.HARDHAT_CONFIG;
  if (previous !== undefined && path.resolve(previous) !== configFile) {
    throw new Error(
      "HARDHAT_CONFIG selects another project. Unset it or select this contracts/hardhat.config.js explicitly.",
    );
  }
  try {
    process.env.HARDHAT_CONFIG = configFile;
    const hre = require("../../contracts/node_modules/hardhat");
    if (path.resolve(hre.config.paths.configFile) !== configFile)
      throw new Error(
        "Hardhat is already initialized for another project. Run this command in a fresh process.",
      );
    return hre;
  } finally {
    if (previous === undefined) delete process.env.HARDHAT_CONFIG;
    else process.env.HARDHAT_CONFIG = previous;
  }
}
export { loadHardhat };

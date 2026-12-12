/** The indexed demo's Base snapshot predates its local vault deployment.
 * The deployment hash still scopes the cache to a particular fork instance. */
export const indexedFork = {
  number: 68_001_374,
  hash: "0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4",
} as const;

export const indexedForkBlock = { number: String(indexedFork.number), hash: indexedFork.hash };

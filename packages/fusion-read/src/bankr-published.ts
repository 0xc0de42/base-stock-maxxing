export default {
  "factory": [
    {
      "type": "function",
      "name": "computeTokenAddress",
      "inputs": [
        {
          "name": "launcher",
          "type": "address",
          "internalType": "address"
        },
        {
          "name": "salt",
          "type": "bytes32",
          "internalType": "bytes32"
        },
        {
          "name": "p",
          "type": "tuple",
          "internalType": "struct LaunchParams",
          "components": [
            {
              "name": "name",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "symbol",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "metadataUri",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "metadataAdmin",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "salt",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "quote",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "totalSupply",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "expectedStartTick",
              "type": "int24",
              "internalType": "int24"
            },
            {
              "name": "deadline",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "curveId",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "econ",
              "type": "tuple",
              "internalType": "struct LaunchEconomics",
              "components": [
                {
                  "name": "buy",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "sell",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "referrerBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "holdersBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "autoLpBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "buybackBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "vestToHoldersBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "vestToHoldersCliff",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "vestToHoldersDuration",
                  "type": "uint64",
                  "internalType": "uint64"
                }
              ]
            },
            {
              "name": "feeRecipients",
              "type": "tuple[]",
              "internalType": "struct FeeRecipient[]",
              "components": [
                {
                  "name": "recipient",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "shareBps",
                  "type": "uint16",
                  "internalType": "uint16"
                }
              ]
            },
            {
              "name": "allowOpenCodeFeeRecipients",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "vestingRecipient",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "vestBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "allowCodeVestingRecipient",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "extraAllocations",
              "type": "tuple[]",
              "internalType": "struct VestingAllocation[]",
              "components": [
                {
                  "name": "recipient",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "amount",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "cliff",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "duration",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "push",
                  "type": "bool",
                  "internalType": "bool"
                }
              ]
            },
            {
              "name": "capExclusions",
              "type": "address[]",
              "internalType": "address[]"
            },
            {
              "name": "devBuyAmountIn",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "devBuyMinOut",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "launchpadId",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "maxOperatorShareBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "operatorPayeesHash",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "authorization",
              "type": "tuple",
              "internalType": "struct IBankrLaunchpadRegistry.LaunchAuthorization",
              "components": [
                {
                  "name": "nonce",
                  "type": "bytes32",
                  "internalType": "bytes32"
                },
                {
                  "name": "deadline",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "signature",
                  "type": "bytes",
                  "internalType": "bytes"
                }
              ]
            },
            {
              "name": "priceAttestation",
              "type": "tuple",
              "internalType": "struct PriceAttestation",
              "components": [
                {
                  "name": "priceUsdE18",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "observedAt",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "expiresAt",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "signature",
                  "type": "bytes",
                  "internalType": "bytes"
                }
              ]
            },
            {
              "name": "extension",
              "type": "tuple",
              "internalType": "struct LaunchExtension",
              "components": [
                {
                  "name": "id",
                  "type": "uint8",
                  "internalType": "uint8"
                },
                {
                  "name": "params",
                  "type": "bytes",
                  "internalType": "bytes"
                },
                {
                  "name": "payee",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "ext",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "codehash",
                  "type": "bytes32",
                  "internalType": "bytes32"
                },
                {
                  "name": "maxBuyPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "maxSellPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "quoteOnly",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "sunsetSecs",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "quoteGas",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "afterGas",
                  "type": "uint24",
                  "internalType": "uint24"
                }
              ]
            },
            {
              "name": "startTime",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "options",
              "type": "bytes",
              "internalType": "bytes"
            }
          ]
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "holderRewardsDeployer",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "hook",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "launcherOf",
      "inputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "ledger",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "poolManager",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "contract IPoolManager"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "poolOf",
      "inputs": [
        {
          "name": "token",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "poolId",
          "type": "bytes32",
          "internalType": "bytes32"
        },
        {
          "name": "key",
          "type": "tuple",
          "internalType": "struct PoolKey",
          "components": [
            {
              "name": "currency0",
              "type": "address",
              "internalType": "Currency"
            },
            {
              "name": "currency1",
              "type": "address",
              "internalType": "Currency"
            },
            {
              "name": "fee",
              "type": "uint24",
              "internalType": "uint24"
            },
            {
              "name": "tickSpacing",
              "type": "int24",
              "internalType": "int24"
            },
            {
              "name": "hooks",
              "type": "address",
              "internalType": "contract IHooks"
            }
          ]
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "settings",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    }
  ],
  "deployer": [
    {
      "type": "function",
      "name": "distributorOfToken",
      "inputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "factory",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    }
  ],
  "holder": [
    {
      "type": "function",
      "name": "assetOf",
      "inputs": [
        {
          "name": "leg",
          "type": "uint8",
          "internalType": "uint8"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "bnkrEpoch",
      "inputs": [],
      "outputs": [
        {
          "name": "epoch",
          "type": "uint256",
          "internalType": "uint256"
        },
        {
          "name": "next",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "claim",
      "inputs": [],
      "outputs": [
        {
          "name": "amounts",
          "type": "uint256[3]",
          "internalType": "uint256[3]"
        }
      ],
      "stateMutability": "nonpayable"
    },
    {
      "type": "function",
      "name": "claimPastBnkr",
      "inputs": [
        {
          "name": "account",
          "type": "address",
          "internalType": "address"
        },
        {
          "name": "epoch",
          "type": "uint256",
          "internalType": "uint256"
        }
      ],
      "outputs": [
        {
          "name": "amount",
          "type": "uint256",
          "internalType": "uint256"
        }
      ],
      "stateMutability": "nonpayable"
    },
    {
      "type": "function",
      "name": "earned",
      "inputs": [
        {
          "name": "leg",
          "type": "uint8",
          "internalType": "uint8"
        },
        {
          "name": "account",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "uint256",
          "internalType": "uint256"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "feeLedger",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "contract IBankrFeeLedger"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "pastBnkr",
      "inputs": [
        {
          "name": "epoch",
          "type": "uint256",
          "internalType": "uint256"
        },
        {
          "name": "account",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "epochToken",
          "type": "address",
          "internalType": "address"
        },
        {
          "name": "owed",
          "type": "uint256",
          "internalType": "uint256"
        },
        {
          "name": "claimable",
          "type": "uint256",
          "internalType": "uint256"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "poolId",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "bytes32",
          "internalType": "bytes32"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "quote",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "rewardExcluded",
      "inputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "bool",
          "internalType": "bool"
        }
      ],
      "stateMutability": "view"
    },
    {
      "type": "function",
      "name": "token",
      "inputs": [],
      "outputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        }
      ],
      "stateMutability": "view"
    }
  ],
  "adapter": [
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "vault",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "quote",
          "type": "address"
        },
        {
          "components": [
            {
              "internalType": "string",
              "name": "name",
              "type": "string"
            },
            {
              "internalType": "string",
              "name": "symbol",
              "type": "string"
            },
            {
              "internalType": "string",
              "name": "metadataURI",
              "type": "string"
            },
            {
              "internalType": "bytes32",
              "name": "salt",
              "type": "bytes32"
            },
            {
              "internalType": "uint256",
              "name": "maxSupply",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "seedShares",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "minCreatorShares",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "quoteBudget",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "deadline",
              "type": "uint256"
            },
            {
              "internalType": "bytes",
              "name": "protocolData",
              "type": "bytes"
            }
          ],
          "internalType": "struct IFusionLaunchAdapter.LaunchConfig",
          "name": "config",
          "type": "tuple"
        }
      ],
      "name": "buildParams",
      "outputs": [
        {
          "components": [
            {
              "internalType": "string",
              "name": "name",
              "type": "string"
            },
            {
              "internalType": "string",
              "name": "symbol",
              "type": "string"
            },
            {
              "internalType": "string",
              "name": "metadataUri",
              "type": "string"
            },
            {
              "internalType": "address",
              "name": "metadataAdmin",
              "type": "address"
            },
            {
              "internalType": "bytes32",
              "name": "salt",
              "type": "bytes32"
            },
            {
              "internalType": "address",
              "name": "quote",
              "type": "address"
            },
            {
              "internalType": "uint256",
              "name": "totalSupply",
              "type": "uint256"
            },
            {
              "internalType": "int24",
              "name": "expectedStartTick",
              "type": "int24"
            },
            {
              "internalType": "uint256",
              "name": "deadline",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "curveId",
              "type": "uint256"
            },
            {
              "components": [
                {
                  "components": [
                    {
                      "internalType": "uint24",
                      "name": "startPips",
                      "type": "uint24"
                    },
                    {
                      "internalType": "uint24",
                      "name": "steadyPips",
                      "type": "uint24"
                    },
                    {
                      "internalType": "uint32",
                      "name": "decaySecs",
                      "type": "uint32"
                    }
                  ],
                  "internalType": "struct BankrTypes.FeeSchedule",
                  "name": "buy",
                  "type": "tuple"
                },
                {
                  "components": [
                    {
                      "internalType": "uint24",
                      "name": "startPips",
                      "type": "uint24"
                    },
                    {
                      "internalType": "uint24",
                      "name": "steadyPips",
                      "type": "uint24"
                    },
                    {
                      "internalType": "uint32",
                      "name": "decaySecs",
                      "type": "uint32"
                    }
                  ],
                  "internalType": "struct BankrTypes.FeeSchedule",
                  "name": "sell",
                  "type": "tuple"
                },
                {
                  "internalType": "uint16",
                  "name": "referrerBps",
                  "type": "uint16"
                },
                {
                  "internalType": "uint16",
                  "name": "holdersBps",
                  "type": "uint16"
                },
                {
                  "internalType": "uint16",
                  "name": "autoLpBps",
                  "type": "uint16"
                },
                {
                  "internalType": "uint16",
                  "name": "buybackBps",
                  "type": "uint16"
                },
                {
                  "internalType": "uint16",
                  "name": "vestToHoldersBps",
                  "type": "uint16"
                },
                {
                  "internalType": "uint64",
                  "name": "vestToHoldersCliff",
                  "type": "uint64"
                },
                {
                  "internalType": "uint64",
                  "name": "vestToHoldersDuration",
                  "type": "uint64"
                }
              ],
              "internalType": "struct BankrTypes.LaunchEconomics",
              "name": "econ",
              "type": "tuple"
            },
            {
              "components": [
                {
                  "internalType": "address",
                  "name": "recipient",
                  "type": "address"
                },
                {
                  "internalType": "uint16",
                  "name": "shareBps",
                  "type": "uint16"
                }
              ],
              "internalType": "struct BankrTypes.FeeRecipient[]",
              "name": "feeRecipients",
              "type": "tuple[]"
            },
            {
              "internalType": "bool",
              "name": "allowOpenCodeFeeRecipients",
              "type": "bool"
            },
            {
              "internalType": "address",
              "name": "vestingRecipient",
              "type": "address"
            },
            {
              "internalType": "uint16",
              "name": "vestBps",
              "type": "uint16"
            },
            {
              "internalType": "bool",
              "name": "allowCodeVestingRecipient",
              "type": "bool"
            },
            {
              "components": [
                {
                  "internalType": "address",
                  "name": "recipient",
                  "type": "address"
                },
                {
                  "internalType": "uint256",
                  "name": "amount",
                  "type": "uint256"
                },
                {
                  "internalType": "uint64",
                  "name": "cliff",
                  "type": "uint64"
                },
                {
                  "internalType": "uint64",
                  "name": "duration",
                  "type": "uint64"
                },
                {
                  "internalType": "bool",
                  "name": "push",
                  "type": "bool"
                }
              ],
              "internalType": "struct BankrTypes.VestingAllocation[]",
              "name": "extraAllocations",
              "type": "tuple[]"
            },
            {
              "internalType": "address[]",
              "name": "capExclusions",
              "type": "address[]"
            },
            {
              "internalType": "uint256",
              "name": "devBuyAmountIn",
              "type": "uint256"
            },
            {
              "internalType": "uint256",
              "name": "devBuyMinOut",
              "type": "uint256"
            },
            {
              "internalType": "uint64",
              "name": "launchpadId",
              "type": "uint64"
            },
            {
              "internalType": "uint16",
              "name": "maxOperatorShareBps",
              "type": "uint16"
            },
            {
              "internalType": "bytes32",
              "name": "operatorPayeesHash",
              "type": "bytes32"
            },
            {
              "components": [
                {
                  "internalType": "bytes32",
                  "name": "nonce",
                  "type": "bytes32"
                },
                {
                  "internalType": "uint256",
                  "name": "deadline",
                  "type": "uint256"
                },
                {
                  "internalType": "bytes",
                  "name": "signature",
                  "type": "bytes"
                }
              ],
              "internalType": "struct BankrTypes.LaunchAuthorization",
              "name": "authorization",
              "type": "tuple"
            },
            {
              "components": [
                {
                  "internalType": "uint256",
                  "name": "priceUsdE18",
                  "type": "uint256"
                },
                {
                  "internalType": "uint64",
                  "name": "observedAt",
                  "type": "uint64"
                },
                {
                  "internalType": "uint64",
                  "name": "expiresAt",
                  "type": "uint64"
                },
                {
                  "internalType": "bytes",
                  "name": "signature",
                  "type": "bytes"
                }
              ],
              "internalType": "struct BankrTypes.PriceAttestation",
              "name": "priceAttestation",
              "type": "tuple"
            },
            {
              "components": [
                {
                  "internalType": "uint8",
                  "name": "id",
                  "type": "uint8"
                },
                {
                  "internalType": "bytes",
                  "name": "params",
                  "type": "bytes"
                },
                {
                  "internalType": "address",
                  "name": "payee",
                  "type": "address"
                },
                {
                  "internalType": "address",
                  "name": "ext",
                  "type": "address"
                },
                {
                  "internalType": "bytes32",
                  "name": "codehash",
                  "type": "bytes32"
                },
                {
                  "internalType": "uint24",
                  "name": "maxBuyPips",
                  "type": "uint24"
                },
                {
                  "internalType": "uint24",
                  "name": "maxSellPips",
                  "type": "uint24"
                },
                {
                  "internalType": "bool",
                  "name": "quoteOnly",
                  "type": "bool"
                },
                {
                  "internalType": "uint32",
                  "name": "sunsetSecs",
                  "type": "uint32"
                },
                {
                  "internalType": "uint24",
                  "name": "quoteGas",
                  "type": "uint24"
                },
                {
                  "internalType": "uint24",
                  "name": "afterGas",
                  "type": "uint24"
                }
              ],
              "internalType": "struct BankrTypes.LaunchExtension",
              "name": "extension",
              "type": "tuple"
            },
            {
              "internalType": "uint64",
              "name": "startTime",
              "type": "uint64"
            },
            {
              "internalType": "bytes",
              "name": "options",
              "type": "bytes"
            }
          ],
          "internalType": "struct BankrTypes.LaunchParams",
          "name": "",
          "type": "tuple"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    }
  ],
  "settings": [
    {
      "type": "function",
      "name": "resolve",
      "inputs": [
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        },
        {
          "name": "",
          "type": "uint256",
          "internalType": "uint256"
        },
        {
          "name": "",
          "type": "tuple",
          "internalType": "struct LaunchParams",
          "components": [
            {
              "name": "name",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "symbol",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "metadataUri",
              "type": "string",
              "internalType": "string"
            },
            {
              "name": "metadataAdmin",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "salt",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "quote",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "totalSupply",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "expectedStartTick",
              "type": "int24",
              "internalType": "int24"
            },
            {
              "name": "deadline",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "curveId",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "econ",
              "type": "tuple",
              "internalType": "struct LaunchEconomics",
              "components": [
                {
                  "name": "buy",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "sell",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "referrerBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "holdersBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "autoLpBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "buybackBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "vestToHoldersBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "vestToHoldersCliff",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "vestToHoldersDuration",
                  "type": "uint64",
                  "internalType": "uint64"
                }
              ]
            },
            {
              "name": "feeRecipients",
              "type": "tuple[]",
              "internalType": "struct FeeRecipient[]",
              "components": [
                {
                  "name": "recipient",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "shareBps",
                  "type": "uint16",
                  "internalType": "uint16"
                }
              ]
            },
            {
              "name": "allowOpenCodeFeeRecipients",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "vestingRecipient",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "vestBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "allowCodeVestingRecipient",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "extraAllocations",
              "type": "tuple[]",
              "internalType": "struct VestingAllocation[]",
              "components": [
                {
                  "name": "recipient",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "amount",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "cliff",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "duration",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "push",
                  "type": "bool",
                  "internalType": "bool"
                }
              ]
            },
            {
              "name": "capExclusions",
              "type": "address[]",
              "internalType": "address[]"
            },
            {
              "name": "devBuyAmountIn",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "devBuyMinOut",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "launchpadId",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "maxOperatorShareBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "operatorPayeesHash",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "authorization",
              "type": "tuple",
              "internalType": "struct IBankrLaunchpadRegistry.LaunchAuthorization",
              "components": [
                {
                  "name": "nonce",
                  "type": "bytes32",
                  "internalType": "bytes32"
                },
                {
                  "name": "deadline",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "signature",
                  "type": "bytes",
                  "internalType": "bytes"
                }
              ]
            },
            {
              "name": "priceAttestation",
              "type": "tuple",
              "internalType": "struct PriceAttestation",
              "components": [
                {
                  "name": "priceUsdE18",
                  "type": "uint256",
                  "internalType": "uint256"
                },
                {
                  "name": "observedAt",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "expiresAt",
                  "type": "uint64",
                  "internalType": "uint64"
                },
                {
                  "name": "signature",
                  "type": "bytes",
                  "internalType": "bytes"
                }
              ]
            },
            {
              "name": "extension",
              "type": "tuple",
              "internalType": "struct LaunchExtension",
              "components": [
                {
                  "name": "id",
                  "type": "uint8",
                  "internalType": "uint8"
                },
                {
                  "name": "params",
                  "type": "bytes",
                  "internalType": "bytes"
                },
                {
                  "name": "payee",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "ext",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "codehash",
                  "type": "bytes32",
                  "internalType": "bytes32"
                },
                {
                  "name": "maxBuyPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "maxSellPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "quoteOnly",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "sunsetSecs",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "quoteGas",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "afterGas",
                  "type": "uint24",
                  "internalType": "uint24"
                }
              ]
            },
            {
              "name": "startTime",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "options",
              "type": "bytes",
              "internalType": "bytes"
            }
          ]
        }
      ],
      "outputs": [
        {
          "name": "",
          "type": "tuple",
          "internalType": "struct CoinTerms",
          "components": [
            {
              "name": "launchpadId",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "quote",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "padTermsHash",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "hook",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "holderLeg",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "legId",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "holderConverts",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "presetId",
              "type": "uint8",
              "internalType": "uint8"
            },
            {
              "name": "presetCodeHash",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "presetDeployer",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "presetDeployerCodeHash",
              "type": "bytes32",
              "internalType": "bytes32"
            },
            {
              "name": "presetSelfPayee",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "presetSite",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "totalSupply",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "capAmount",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "capSecs",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "capController",
              "type": "address",
              "internalType": "address"
            },
            {
              "name": "metadataMaxBytes",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "startTime",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "vestCliffSecs",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "vestSecs",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "devBuyMaxBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "maxFeeRecipients",
              "type": "uint8",
              "internalType": "uint8"
            },
            {
              "name": "holdersBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "autoLpBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "buybackBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "vestBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "vestToHoldersBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "vestToHoldersCliff",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "vestToHoldersDuration",
              "type": "uint64",
              "internalType": "uint64"
            },
            {
              "name": "vestedAmount",
              "type": "uint256",
              "internalType": "uint256"
            },
            {
              "name": "bankrFeeBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "bankrMinPips",
              "type": "uint24",
              "internalType": "uint24"
            },
            {
              "name": "holdersShareBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "waiveBnkrPair",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "takeover",
              "type": "bool",
              "internalType": "bool"
            },
            {
              "name": "ctoNotice",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "ctoGrace",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "minRoundTripPips",
              "type": "uint24",
              "internalType": "uint24"
            },
            {
              "name": "referrerBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "pool",
              "type": "tuple",
              "internalType": "struct PoolInit",
              "components": [
                {
                  "name": "token",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "startAt",
                  "type": "uint40",
                  "internalType": "uint40"
                },
                {
                  "name": "creatorLp",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "decayLp",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "buyback",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "buy",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "sell",
                  "type": "tuple",
                  "internalType": "struct FeeSchedule",
                  "components": [
                    {
                      "name": "startPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "steadyPips",
                      "type": "uint24",
                      "internalType": "uint24"
                    },
                    {
                      "name": "decaySecs",
                      "type": "uint32",
                      "internalType": "uint32"
                    }
                  ]
                },
                {
                  "name": "compoundFloor",
                  "type": "uint128",
                  "internalType": "uint128"
                },
                {
                  "name": "compoundCap",
                  "type": "uint128",
                  "internalType": "uint128"
                },
                {
                  "name": "compoundInterval",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "compoundShareBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "compoundDeviationTicks",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "bandHalfWidth",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "bandGrid",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "swapCapTicks",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "buybackInterval",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "buybackRetry",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "fillTravelTicks",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "fillStartGapTicks",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "refTauSecs",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "ext",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "quoteGas",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "afterGas",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "feeCeilingPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "bankrNum",
                  "type": "uint8",
                  "internalType": "uint8"
                },
                {
                  "name": "bankrDen",
                  "type": "uint8",
                  "internalType": "uint8"
                },
                {
                  "name": "codehash",
                  "type": "bytes32",
                  "internalType": "bytes32"
                },
                {
                  "name": "maxBuyPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "maxSellPips",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "payee",
                  "type": "address",
                  "internalType": "address"
                },
                {
                  "name": "quoteOnly",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "sunsetSecs",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "ownerSwitch",
                  "type": "bool",
                  "internalType": "bool"
                }
              ]
            },
            {
              "name": "extMaxPips",
              "type": "uint24",
              "internalType": "uint24"
            },
            {
              "name": "rewardStreamSecs",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "rewardRestartBps",
              "type": "uint16",
              "internalType": "uint16"
            },
            {
              "name": "tokenActivationDivisor",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "bnkrActivationDivisor",
              "type": "uint32",
              "internalType": "uint32"
            },
            {
              "name": "quoteActivation",
              "type": "uint128",
              "internalType": "uint128"
            },
            {
              "name": "curve",
              "type": "tuple",
              "internalType": "struct CurveRules",
              "components": [
                {
                  "name": "minDepthDiv",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "maxDensity",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "placeTicks",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "placeBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "nearTicks",
                  "type": "uint24",
                  "internalType": "uint24"
                },
                {
                  "name": "nearStep",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "dustPpm",
                  "type": "uint32",
                  "internalType": "uint32"
                },
                {
                  "name": "builtIn",
                  "type": "bool",
                  "internalType": "bool"
                }
              ]
            }
          ]
        },
        {
          "name": "",
          "type": "bytes32",
          "internalType": "bytes32"
        },
        {
          "name": "",
          "type": "address",
          "internalType": "address"
        },
        {
          "name": "",
          "type": "tuple",
          "internalType": "struct IBankrLaunchpadRegistry.PadTerms",
          "components": [
            {
              "name": "payees",
              "type": "address[]",
              "internalType": "address[]"
            },
            {
              "name": "steadySharesWad",
              "type": "uint256[]",
              "internalType": "uint256[]"
            },
            {
              "name": "decay",
              "type": "tuple",
              "internalType": "struct IBankrLaunchpadRegistry.DecaySplit",
              "components": [
                {
                  "name": "on",
                  "type": "bool",
                  "internalType": "bool"
                },
                {
                  "name": "autoLpBps",
                  "type": "uint16",
                  "internalType": "uint16"
                },
                {
                  "name": "sharesWad",
                  "type": "uint256[]",
                  "internalType": "uint256[]"
                }
              ]
            }
          ]
        }
      ],
      "stateMutability": "view"
    }
  ]
};

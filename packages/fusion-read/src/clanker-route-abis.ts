export default {
  "factory": [
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "token",
          "type": "address"
        }
      ],
      "name": "creatorRights",
      "outputs": [
        {
          "components": [
            {
              "internalType": "address",
              "name": "originalCreator",
              "type": "address"
            },
            {
              "internalType": "address",
              "name": "currentCreator",
              "type": "address"
            },
            {
              "internalType": "address",
              "name": "pendingCreator",
              "type": "address"
            },
            {
              "internalType": "address",
              "name": "creatorFeeRecipient",
              "type": "address"
            },
            {
              "internalType": "bytes32",
              "name": "poolId",
              "type": "bytes32"
            },
            {
              "internalType": "bool",
              "name": "metadataEditable",
              "type": "bool"
            }
          ],
          "internalType": "struct ClankerV5Types.CreatorRights",
          "name": "",
          "type": "tuple"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "hook",
      "outputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "address",
          "name": "token",
          "type": "address"
        }
      ],
      "name": "isLaunchToken",
      "outputs": [
        {
          "internalType": "bool",
          "name": "",
          "type": "bool"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "poolManager",
      "outputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "tickSpacing",
      "outputs": [
        {
          "internalType": "int24",
          "name": "",
          "type": "int24"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    }
  ],
  "hook": [
    {
      "inputs": [],
      "name": "factory",
      "outputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [
        {
          "internalType": "bytes32",
          "name": "poolId",
          "type": "bytes32"
        }
      ],
      "name": "poolConfig",
      "outputs": [
        {
          "internalType": "bool",
          "name": "initialized",
          "type": "bool"
        },
        {
          "internalType": "bool",
          "name": "tokenIsCurrency0",
          "type": "bool"
        },
        {
          "internalType": "address",
          "name": "token",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "quoteToken",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "currentCreator",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "creatorFeeRecipient",
          "type": "address"
        },
        {
          "components": [
            {
              "internalType": "uint32",
              "name": "protocolTaxShare",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "minimumProtocolFeeRate",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "maximumProtocolFeeRate",
              "type": "uint32"
            },
            {
              "internalType": "address",
              "name": "protocolFeeRecipient",
              "type": "address"
            }
          ],
          "internalType": "struct ClankerV5Types.ProtocolFeeConfiguration",
          "name": "protocolFeeConfiguration",
          "type": "tuple"
        },
        {
          "components": [
            {
              "internalType": "uint32",
              "name": "startTotalFeeRate",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "windowSeconds",
              "type": "uint32"
            }
          ],
          "internalType": "struct ClankerV5Types.AntiSnipeConfiguration",
          "name": "antiSnipeConfiguration",
          "type": "tuple"
        },
        {
          "internalType": "uint48",
          "name": "launchTime",
          "type": "uint48"
        },
        {
          "internalType": "bool",
          "name": "antiSnipeEnabled",
          "type": "bool"
        },
        {
          "internalType": "address",
          "name": "integratorFeeRecipient",
          "type": "address"
        },
        {
          "internalType": "address",
          "name": "dividend",
          "type": "address"
        },
        {
          "components": [
            {
              "internalType": "uint32",
              "name": "buyTaxRate",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "sellTaxRate",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "creatorAllocationShare",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "burnAllocationShare",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "dividendAllocationShare",
              "type": "uint32"
            },
            {
              "internalType": "uint32",
              "name": "integratorAllocationShare",
              "type": "uint32"
            },
            {
              "internalType": "uint256",
              "name": "minimumDividendHolding",
              "type": "uint256"
            }
          ],
          "internalType": "struct ClankerV5Types.TaxConfiguration",
          "name": "taxConfiguration",
          "type": "tuple"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    },
    {
      "inputs": [],
      "name": "poolManager",
      "outputs": [
        {
          "internalType": "address",
          "name": "",
          "type": "address"
        }
      ],
      "stateMutability": "view",
      "type": "function"
    }
  ]
};

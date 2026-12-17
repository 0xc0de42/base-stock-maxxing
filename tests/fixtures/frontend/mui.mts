import type { IndexHolding } from "../../../frontend/src/fusion/index/types.ts";

// Indexed preset block 71222161. Amounts and rates come from createPortfolio,
// settlement from FeeAllocated and routes from the executor at block 71222163.
export const muiLaunch = {
  hash: "0xc7caa0644dbfcf289f65ceb3d02210381291d44ec31da21979046042a7d7111b",
  mui: "0x7d2A044cB6c90110aE2389fDaF6A53A4587f899d",
  fees: {
    depositRate: 2000000n,
    withdrawalRate: 2000000n,
    accumulationBps: 5000n
  },
  weights: [
    5000n,
    5000n,
    0n,
    0n,
    0n
  ],
  fee: {
    holder: "0x0cdf9fa9934aC2F8615d2ccD2b65A9968a275C1b",
    isDeposit: true,
    gross: 4950002n,
    totalFee: 99001n,
    protocol: 24750n,
    basket: 37126n,
    creatorFee: 37125n,
    avantis: 0n,
    reserved1: 0n,
    reserved2: 0n
  }
};

export const muiHoldings: IndexHolding[] = [
  {
    token: {
      address: "0x16332535E2c27da578bC2e82bEb09Ce9d3C8EB07",
      name: "ClawBank",
      symbol: "ClawBank",
      decimals: 18
    },
    amount: 146154063526006136545364n,
    route: {
      kind: "v4",
      pools: [
        {
          currency0: "0x4200000000000000000000000000000000000006",
          currency1: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          hooks: "0x0000000000000000000000000000000000000000",
          fee: 3000,
          tickSpacing: 60
        },
        {
          currency0: "0x16332535E2c27da578bC2e82bEb09Ce9d3C8EB07",
          currency1: "0x4200000000000000000000000000000000000006",
          hooks: "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC",
          fee: 8388608,
          tickSpacing: 200
        }
      ]
    }
  },
  {
    token: {
      address: "0x22aF33FE49fD1Fa80c7149773dDe5890D3c76F3b",
      name: "BankrCoin",
      symbol: "BNKR",
      decimals: 18
    },
    amount: 3348526288948513634161n,
    route: {
      kind: "v3",
      tokens: [
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "0x4200000000000000000000000000000000000006",
        "0x22aF33FE49fD1Fa80c7149773dDe5890D3c76F3b"
      ],
      fees: [
        100,
        10000
      ]
    }
  },
  {
    token: {
      address: "0xB2000000000000000000000d8Ce462E99ee7A47B",
      name: "Advanced Micro Devices, Inc.",
      symbol: "AMDc",
      decimals: 8
    },
    amount: 109162n,
    route: {
      kind: "aerodrome",
      pool: "0x138Cb591C4A7D854D796E1906af8228d84CB7642"
    }
  },
  {
    token: {
      address: "0xb20000000000000000000016e38FD364d271Ba28",
      name: "Anthropic, PBC",
      symbol: "ANTc",
      decimals: 8
    },
    amount: 365977n,
    route: {
      kind: "aerodrome",
      pool: "0x599C4225FE90214795a0be228D20d7680f8CED15"
    }
  },
  {
    token: {
      address: "0xb2000000000000000000002D0BA3164cc74f58B7",
      name: "Alphabet Inc.",
      symbol: "GOOGLc",
      decimals: 8
    },
    amount: 183514n,
    route: {
      kind: "aerodrome",
      pool: "0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3"
    }
  },
  {
    token: {
      address: "0xb200000000000000000000C2e324d24d7eEcd1fb",
      name: "Apple Inc.",
      symbol: "AAPLc",
      decimals: 8
    },
    amount: 147446n,
    route: {
      kind: "aerodrome",
      pool: "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6"
    }
  },
  {
    token: {
      address: "0xb200000000000000000000d9192b6B456483C2E8",
      name: "Amazon.com Inc.",
      symbol: "AMZNc",
      decimals: 8
    },
    amount: 193980n,
    route: {
      kind: "aerodrome",
      pool: "0x532e0F46d1e528507FC9454d5847C231f23bDDf6"
    }
  },
  {
    token: {
      address: "0xb334eC47d648f1874f6DcA64706A5cC6cd5eCccc",
      name: "Tortoise",
      symbol: "TORTOISE",
      decimals: 18
    },
    amount: 1831125759914971907781n,
    route: {
      kind: "v4",
      pools: [
        {
          currency0: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          currency1: "0xb334eC47d648f1874f6DcA64706A5cC6cd5eCccc",
          tickSpacing: 200,
          fee: 0,
          hooks: "0x5E320eA6278107968C119942E57d876c5F922AcC"
        }
      ]
    }
  },
  {
    token: {
      address: "0xB695559b26BB2c9703ef1935c37AeaE9526bab07",
      name: "Moltbook",
      symbol: "MOLT",
      decimals: 18
    },
    amount: 496506497400911929403467n,
    route: {
      kind: "v4",
      pools: [
        {
          currency0: "0x4200000000000000000000000000000000000006",
          currency1: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          hooks: "0x0000000000000000000000000000000000000000",
          fee: 3000,
          tickSpacing: 60
        },
        {
          currency0: "0x4200000000000000000000000000000000000006",
          currency1: "0xB695559b26BB2c9703ef1935c37AeaE9526bab07",
          hooks: "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC",
          fee: 8388608,
          tickSpacing: 200
        }
      ]
    }
  },
  {
    token: {
      address: "0xCe16Ef461d88256D2D80DFD31F0D9E7a9fD59213",
      name: "MOLT BUNKER",
      symbol: "BUNKER",
      decimals: 18
    },
    amount: 245311834995724431044497n,
    route: {
      kind: "v4",
      pools: [
        {
          currency0: "0x4200000000000000000000000000000000000006",
          currency1: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          hooks: "0x0000000000000000000000000000000000000000",
          fee: 3000,
          tickSpacing: 60
        },
        {
          currency0: "0x4200000000000000000000000000000000000006",
          currency1: "0xCe16Ef461d88256D2D80DFD31F0D9E7a9fD59213",
          hooks: "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC",
          fee: 8388608,
          tickSpacing: 200
        }
      ]
    }
  }
];

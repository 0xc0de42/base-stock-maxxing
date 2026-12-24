// Stable identities. Recipe numbers and keys are independent of display order.
export const creators = {
  4: "@siliconvalley",
  5: "@elonmaxi",
  6: "@based",
  7: "@degen",
  8: "@tradfi",
  9: "@architect",
  10: "@contrarian",
  11: "@memelab",
} as const;

export const clanker = {
  BUNKER: "0xCe16Ef461d88256D2D80DFD31F0D9E7a9fD59213",
  DRB: "0x3ec2156D4c0A9CBdAB4a016633b7BcF6a8d68Ea2",
  noice: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69",
  ClawBank: "0x16332535E2c27da578bC2e82bEb09Ce9d3C8EB07",
  TORTOISE: "0xb334eC47d648f1874f6DcA64706A5cC6cd5eCccc",
  AX1: "0x0947FB7076BFa307796F8fd533055f6016C6cccC",
  BNKR: "0x22aF33FE49fD1Fa80c7149773dDe5890D3c76F3b",
  CLANKER: "0x1bc0c42215582d5A085795f4baDbaC3ff36d1Bcb",
  boar: "0x0cbf291Ba052174879d90bf781dF1A5F2BC5Bb07",
  MOLT: "0xB695559b26BB2c9703ef1935c37AeaE9526bab07",
  MILF: "0x2d4bCC58fd1B101ae71c4B15C02178e1fBe777dF",
} as const;

export type Pick =
  | { kind: "stock"; key: string; bps: number }
  | { kind: "clanker"; key: keyof typeof clanker; bps: number }
  | { kind: "child"; key: string; bps: number };

export interface Basket {
  key: string;
  picks: Pick[];
}

export interface Recipe extends Basket {
  id: number;
  title: string;
  creator: keyof typeof creators;
}

const stock = (key: string, bps: number): Pick => ({ kind: "stock", key, bps });
const token = (key: keyof typeof clanker, bps: number): Pick => ({ kind: "clanker", key, bps });
const child = (key: string, bps: number): Pick => ({ kind: "child", key, bps });

export const recipes: Recipe[] = [
  { id: 1, key: "OVERLORD", title: "AI Overlords", creator: 4,
    picks: [stock("NVDAc", 3500), stock("MSFTc", 2500), stock("GOOGLc", 2000), stock("PLTRc", 2000)] },
  { id: 2, key: "ELON", title: "Elon Empire", creator: 5,
    picks: [stock("SPCXc", 5500), stock("TSLAc", 4500)] },
  { id: 3, key: "RAM", title: "Memory Is Money", creator: 4,
    picks: [stock("MUc", 4000), stock("SNDKc", 3500), stock("AMDc", 2500)] },
  { id: 4, key: "SCROLL", title: "The Attention Economy", creator: 8,
    picks: [stock("METAc", 4000), stock("GOOGLc", 3500), stock("AMZNc", 2500)] },
  { id: 5, key: "MAG7", title: "Magnificent Seven", creator: 8,
    picks: [stock("AAPLc", 1500), stock("MSFTc", 1500), stock("NVDAc", 1400), stock("AMZNc", 1400), stock("GOOGLc", 1400), stock("METAc", 1400), stock("TSLAc", 1400)] },
  { id: 6, key: "SATOSHI", title: "Silicon & Satoshi", creator: 6,
    picks: [stock("MSTRc", 4000), stock("NVDAc", 2500), stock("AMDc", 2000), token("AX1", 1500)] },
  { id: 7, key: "USA", title: "The American Dream", creator: 8,
    picks: [stock("AAPLc", 2500), stock("AMZNc", 2500), stock("MSFTc", 2000), stock("TSLAc", 1500), stock("GOOGLc", 1500)] },
  { id: 8, key: "STACK", title: "The AI Supply Chain", creator: 9,
    picks: [child("OVERLORD", 4500), child("RAM", 3500), stock("AMZNc", 2000)] },
  { id: 9, key: "WTF", title: "The Future Is Weird", creator: 10,
    picks: [child("ELON", 3500), child("OVERLORD", 3500), child("SATOSHI", 3000)] },
  { id: 10, key: "FUSION", title: "Fusion All Stars", creator: 9,
    picks: [child("MAG7", 4000), child("ELON", 2000), child("RAM", 2000), child("SATOSHI", 2000)] },
  { id: 11, key: "ROBOT", title: "The Robot Revolution", creator: 5,
    picks: [stock("TSLAc", 4000), stock("NVDAc", 3500), stock("PLTRc", 2500)] },
  { id: 12, key: "MARS", title: "Escape Earth", creator: 5,
    picks: [stock("SPCXc", 6000), stock("TSLAc", 2500), stock("PLTRc", 1500)] },
  { id: 13, key: "CLOUD", title: "Cloud Wars", creator: 4,
    picks: [stock("AMZNc", 3500), stock("MSFTc", 3500), stock("GOOGLc", 3000)] },
  { id: 14, key: "ARMS", title: "The AI Arms Race", creator: 4,
    picks: [stock("NVDAc", 4000), stock("AMDc", 3000), stock("MUc", 2000), stock("SNDKc", 1000)] },
  { id: 15, key: "WATCH", title: "Surveillance Capitalism", creator: 10,
    picks: [stock("PLTRc", 4000), stock("METAc", 3000), stock("GOOGLc", 3000)] },
  { id: 16, key: "ADHD", title: "The Attention Span", creator: 7,
    picks: [stock("METAc", 5000), stock("GOOGLc", 3000), stock("AAPLc", 2000)] },
  { id: 17, key: "MAFIA", title: "Base Mafia", creator: 6,
    picks: [token("BNKR", 4000), token("AX1", 3500), token("ClawBank", 2500)] },
  { id: 18, key: "BRIDGE", title: "Wall Street Meets Base", creator: 6,
    picks: [stock("AAPLc", 2500), stock("MSFTc", 2500), token("BNKR", 2500), token("AX1", 2500)] },
  { id: 19, key: "MAXI", title: "Bitcoin Maximalist", creator: 10,
    picks: [stock("MSTRc", 8000), stock("NVDAc", 2000)] },
  { id: 20, key: "AGENTS", title: "The Agent Economy", creator: 6,
    picks: [token("BNKR", 3000), token("ClawBank", 2500), stock("PLTRc", 2500), stock("NVDAc", 2000)] },
  { id: 21, key: "CHAIN", title: "From Silicon to Chains", creator: 6,
    picks: [stock("NVDAc", 2500), stock("AMDc", 2500), stock("MSTRc", 2500), token("AX1", 2500)] },
  { id: 22, key: "SECRET", title: "My Wife Doesn't Know", creator: 7,
    picks: [stock("MSTRc", 3500), stock("TSLAc", 3000), stock("SPCXc", 2000), token("AX1", 1500)] },
  { id: 23, key: "YOLO", title: "I Hate Diversification", creator: 7,
    picks: [stock("NVDAc", 9000), stock("AMDc", 1000)] },
  { id: 24, key: "BOOMER", title: "Boomer Portfolio", creator: 8,
    picks: [stock("AAPLc", 4000), stock("MSFTc", 3500), stock("AMZNc", 2500)] },
  { id: 25, key: "BRO", title: "Trust Me Bro", creator: 7,
    picks: [token("AX1", 3000), token("BNKR", 3000), token("ClawBank", 2000), stock("MSTRc", 2000)] },
  { id: 26, key: "GRASS", title: "Touch Grass", creator: 5,
    picks: [stock("SPCXc", 3500), stock("TSLAc", 3500), stock("AAPLc", 3000)] },
  { id: 27, key: "DEGEN", title: "The Ultimate Degen", creator: 7,
    picks: [child("SECRET", 3500), child("BRO", 3500), child("YOLO", 3000)] },
  { id: 28, key: "SING", title: "The Singularity", creator: 9,
    picks: [child("OVERLORD", 3000), child("ROBOT", 2500), child("CLOUD", 2500), child("AGENTS", 2000)] },
  { id: 29, key: "MONEY", title: "Old Money vs New Money", creator: 10,
    picks: [child("BOOMER", 5000), child("MAFIA", 5000)] },
  { id: 30, key: "ALL", title: "The Everything Basket", creator: 9,
    picks: [child("MAG7", 3000), child("ELON", 1500), child("RAM", 1500), child("MAFIA", 2000), child("MAXI", 1000), stock("PLTRc", 1000)] },
  { id: 31, key: "ZOO", title: "Slow and Furious", creator: 11,
    picks: [token("TORTOISE", 5000), token("boar", 5000)] },
  { id: 32, key: "POSTS", title: "Terminally Online", creator: 11,
    picks: [token("noice", 4000), token("DRB", 3500), token("MILF", 2500)] },
  { id: 33, key: "MOLTCLUB", title: "Molt After Dark", creator: 11,
    picks: [token("MOLT", 4500), token("BUNKER", 3500), token("ClawBank", 2000)] },
  { id: 34, key: "ORIGINS", title: "Clanker Originals", creator: 6,
    picks: [token("CLANKER", 4000), token("BNKR", 3000), token("DRB", 2000), token("noice", 1000)] },
  { id: 35, key: "WILD", title: "Animal Spirits", creator: 7,
    picks: [token("boar", 3000), token("TORTOISE", 2500), token("MILF", 2000), token("DRB", 1500), token("CLANKER", 1000)] },
  { id: 36, key: "MUSEUM", title: "Meme Museum", creator: 9,
    picks: [child("ZOO", 3000), child("POSTS", 3000), child("MOLTCLUB", 2500), child("ORIGINS", 1500)] },
];

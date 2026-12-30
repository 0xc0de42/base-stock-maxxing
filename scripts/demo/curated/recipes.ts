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

export type Pick =
  | { kind: "stock"; key: string; bps: number }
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
  { id: 7, key: "USA", title: "The American Dream", creator: 8,
    picks: [stock("AAPLc", 2500), stock("AMZNc", 2500), stock("MSFTc", 2000), stock("TSLAc", 1500), stock("GOOGLc", 1500)] },
  { id: 8, key: "STACK", title: "The AI Supply Chain", creator: 9,
    picks: [child("OVERLORD", 4500), child("RAM", 3500), stock("AMZNc", 2000)] },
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
  { id: 19, key: "MAXI", title: "Bitcoin Maximalist", creator: 10,
    picks: [stock("MSTRc", 8000), stock("NVDAc", 2000)] },
  { id: 23, key: "YOLO", title: "I Hate Diversification", creator: 7,
    picks: [stock("NVDAc", 9000), stock("AMDc", 1000)] },
  { id: 24, key: "BOOMER", title: "Boomer Portfolio", creator: 8,
    picks: [stock("AAPLc", 4000), stock("MSFTc", 3500), stock("AMZNc", 2500)] },
  { id: 26, key: "GRASS", title: "Touch Grass", creator: 5,
    picks: [stock("SPCXc", 3500), stock("TSLAc", 3500), stock("AAPLc", 3000)] },
];

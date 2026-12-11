export const MARKET_TONES = [
  { bg: "bg-[#5B31FF]", text: "text-white" },
  { bg: "bg-[var(--fusion-accent,#D0FF00)]", text: "text-[#070808]" },
  { bg: "bg-[#F0B90B]", text: "text-[#070808]" },
  { bg: "bg-[#2EBD85]", text: "text-[#070808]" },
  { bg: "bg-[#9C85FF]", text: "text-[#070808]" },
  { bg: "bg-[#FF6B3D]", text: "text-[#070808]" },
  { bg: "bg-[#3DA9FC]", text: "text-[#070808]" },
];

export function marketTone(symbol: string) {
  let hash = 0;
  for (const ch of symbol) hash += ch.charCodeAt(0);
  return MARKET_TONES[hash % MARKET_TONES.length];
}

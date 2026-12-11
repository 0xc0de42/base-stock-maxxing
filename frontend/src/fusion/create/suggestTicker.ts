export function suggestTicker(name: string) {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!words.length) return "";
  if (words.length === 1) return words[0].slice(0, 6);
  const initials = words.map((word) => word[0]).join("");
  return (
    initials.length >= 3
      ? initials
      : initials + words[words.length - 1].slice(1, 4 - initials.length + 1)
  ).slice(0, 6);
}

// Base factories and launch event topics from https://www.clanker.world/api/metadata/factories.
// The type is the discriminator returned by /api/tokens. V4 and V4.1 share a factory.
export const BASE_CLANKER_DEPLOYMENTS = [
  { version: "v0", type: "proxy", factory: "0x250c9FB2b411B48273f69879007803790A6AeA47",
    tokenCreatedTopic: "0xcd465acec733178787a0c3bc8cd8f6eae657c45b61c6a3e15d13c176c9c536ad" },
  { version: "v1", type: "clanker", factory: "0x9B84fcE5Dcd9a38d2D01d5D72373F6b6b067c3e1",
    tokenCreatedTopic: "0x0e9d60e5c5597233717659e7b39411e0a61e7177252521b9c6f515f75f6fef01" },
  { version: "v2", type: "clanker_v2", factory: "0x732560fa1d1A76350b1A500155BA978031B53833",
    tokenCreatedTopic: "0x0e9d60e5c5597233717659e7b39411e0a61e7177252521b9c6f515f75f6fef01" },
  { version: "v3", type: "clanker_v3", factory: "0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E",
    tokenCreatedTopic: "0x8df367d10c042c43a79f6842addf298c4b250b4cb2145cae311c9ba110ff8e17" },
  { version: "v3 presale", type: "clanker_v3_presale", factory: "0x71cDc0bDF30F5601fb0ac80Cf1d20B771342C035",
    tokenCreatedTopic: "0x8df367d10c042c43a79f6842addf298c4b250b4cb2145cae311c9ba110ff8e17" },
  { version: "v3.1", type: "clanker_v3_1", factory: "0x2A787b2362021cC3eEa3C24C4748a6cD5B687382",
    tokenCreatedTopic: "0x6b04d68ca5c822b9c981d731c83ecb1356b96c8596c7659d397d234856a4537b" },
  { version: "v4", type: "clanker_v4", factory: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9",
    tokenCreatedTopic: "0x9299d1d1a88d8e1abdc591ae7a167a6bc63a8f17d695804e9091ee33aa89fb67" },
  { version: "v5", type: "clanker_tax", factory: "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0",
    tokenCreatedTopic: "0x207384e895174175cc774fe7f7457b37c382f27ebf53d37d5257b862f80eaf9c" },
] as const;

export type ClankerVersion = typeof BASE_CLANKER_DEPLOYMENTS[number]["version"];

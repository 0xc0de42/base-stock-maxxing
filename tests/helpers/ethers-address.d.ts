import "ethers";
// ethers validates these addresses and always returns a checksummed 0x-prefixed
// hex string. Preserve that invariant when constructing typed test fixtures.
declare module "ethers" {
  export function id(value: string): `0x${string}`;
  export function keccak256(value: import("ethers").BytesLike): `0x${string}`;
  export function toBeHex(
    value: import("ethers").BigNumberish,
    width?: import("ethers").Numeric,
  ): `0x${string}`;
  export function getAddress(address: string): `0x${string}`;
  export function getCreateAddress(transaction: {
    from: string;
    nonce: import("ethers").BigNumberish;
  }): `0x${string}`;
  export function getCreate2Address(
    from: string,
    salt: import("ethers").BytesLike,
    initCodeHash: import("ethers").BytesLike,
  ): `0x${string}`;
}

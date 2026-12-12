// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev Generated from the A3 reviewed Base CL10 registry. Identity only, not
/// a guarantee of current liquidity or transferable B20 balances.
library A3StockPools {
    function pool(address stock) internal pure returns (address) {
        if (stock == address(bytes20(hex"b200000000000000000000c2e324d24d7eecd1fb"))) return address(bytes20(hex"f5fcb9cdafce67d50afef298f88e709d2b946ba6")); // AAPLc
        if (stock == address(bytes20(hex"b2000000000000000000000d8ce462e99ee7a47b"))) return address(bytes20(hex"138cb591c4a7d854d796e1906af8228d84cb7642")); // AMDc
        if (stock == address(bytes20(hex"b200000000000000000000d9192b6b456483c2e8"))) return address(bytes20(hex"532e0f46d1e528507fc9454d5847c231f23bddf6")); // AMZNc
        if (stock == address(bytes20(hex"b20000000000000000000016e38fd364d271ba28"))) return address(bytes20(hex"599c4225fe90214795a0be228d20d7680f8ced15")); // ANTc
        if (stock == address(bytes20(hex"b2000000000000000000002d0ba3164cc74f58b7"))) return address(bytes20(hex"16c70f04c3080a127486cdf5a4c33c066bbf47c3")); // GOOGLc
        if (stock == address(bytes20(hex"b2000000000000000000008bc8786b856e61707c"))) return address(bytes20(hex"d072410fa13d242e1d53721bcf7af02e3455dc96")); // METAc
        if (stock == address(bytes20(hex"b200000000000000000000ab99cfa739e253872b"))) return address(bytes20(hex"2740c0faab738f6e346e545fde02aef9b1a01ee7")); // MSFTc
        if (stock == address(bytes20(hex"b2000000000000000000004884b426556b92883d"))) return address(bytes20(hex"66dcd42e6314b287110922ae36cb2a8bdeecc153")); // MSTRc
        if (stock == address(bytes20(hex"b200000000000000000000fd2f87532b90095211"))) return address(bytes20(hex"41e21950362b1014bc629252ecfff8fca5f1646c")); // MUc
        if (stock == address(bytes20(hex"b20000000000000000000078ee7ce2fe4908108c"))) return address(bytes20(hex"f668e21993f0acd7ab00bb1cfbaed0df28a3c8ec")); // NVDAc
        if (stock == address(bytes20(hex"b2000000000000000000007d16372840df4dabbe"))) return address(bytes20(hex"a0473ced0cd1bfb857e3e04b5fa4b6af18c5e44d")); // PLTRc
        if (stock == address(bytes20(hex"b200000000000000000000397293cb8cda9a10c5"))) return address(bytes20(hex"2836e062a3fe75943a7f4a552e2365b98e414e75")); // SNDKc
        if (stock == address(bytes20(hex"b2000000000000000000007b9fcbd005511acbd5"))) return address(bytes20(hex"880db7dda4407d99508574e680d067d1164b3cfe")); // SPCXc
        if (stock == address(bytes20(hex"b2000000000000000000001e800a7f5189430cd0"))) return address(bytes20(hex"7a33000372f3f028f074182ccb9d16cbeefbf920")); // TSLAc
        return address(0);
    }
}

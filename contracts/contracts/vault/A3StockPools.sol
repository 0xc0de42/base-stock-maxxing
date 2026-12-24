// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev Generated from backend/src/catalog/cstockPools.json by
/// scripts/contracts/export-stock-pools.cts. Do not edit. Identity only, not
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
        if (stock == address(bytes20(hex"b200000000000000000000cf36d05963a3e2205c"))) return address(bytes20(hex"fb35d41801893197b5a4d477d0bf6737d2ad6106")); // AAOIc
        if (stock == address(bytes20(hex"b20000000000000000000034533ed3961f222cd4"))) return address(bytes20(hex"80997e422e1d03f8d41fe831a306df674128050d")); // ADBEc
        if (stock == address(bytes20(hex"b200000000000000000000fc737aea6196ab5a4c"))) return address(bytes20(hex"086a1447d0851f0aea9d09d6c547fec8e97be413")); // AVGOc
        if (stock == address(bytes20(hex"b20000000000000000000016f9dfe862feba122b"))) return address(bytes20(hex"de2bfe5409ad9e825cdb3562a06edafb9d753dfc")); // BEc
        if (stock == address(bytes20(hex"b20000000000000000000024170488e788cbbcb4"))) return address(bytes20(hex"bc5682de77d729397739982a577b7963ef2f6556")); // BRK.Bc
        if (stock == address(bytes20(hex"b20000000000000000000019f6e7c675b73c2e4d"))) return address(bytes20(hex"294666ad6a415e8c33af801225c04079bb4f1133")); // CRCLc
        if (stock == address(bytes20(hex"b200000000000000000000f111184a74720787e6"))) return address(bytes20(hex"4d942b4239e0894e5a80ca2b3944e3467f4ee464")); // CRWVc
        if (stock == address(bytes20(hex"b2000000000000000000007790ed6e48e06ed935"))) return address(bytes20(hex"e1199a8b3cc490e2538adbd24c4853f78cbcaa07")); // GMEc
        if (stock == address(bytes20(hex"b20000000000000000000043a599976181bcf336"))) return address(bytes20(hex"41d7793faa4ca181b6f021423ff3f9015c00b2ff")); // HIMSc
        if (stock == address(bytes20(hex"b2000000000000000000006f944897540579d3f2"))) return address(bytes20(hex"25b45ff27bd03dafa0c0bf458762ffd0911fa9de")); // HOODc
        if (stock == address(bytes20(hex"b2000000000000000000004aff16039ba04bdfbc"))) return address(bytes20(hex"3d384288fa79b51de882b06b617ab7989ccad4f3")); // INTCc
        if (stock == address(bytes20(hex"b20000000000000000000054e32549296d805cb2"))) return address(bytes20(hex"6a8d692bbb4f5985cc22dcb6d2ba0a6a50f555d9")); // IQQc
        if (stock == address(bytes20(hex"b200000000000000000000edd89a22daa6fc7810"))) return address(bytes20(hex"ffb4a6e8705b25dcb593b4ac1756b8fd3a558aa9")); // IVVc
        if (stock == address(bytes20(hex"b200000000000000000000ffef181db6dc5ed6a3"))) return address(bytes20(hex"59c7a81e752fca11b89e29fa98e56a6f2ead5fb3")); // KOc
        if (stock == address(bytes20(hex"b200000000000000000000eda6c2c6f11e0f838f"))) return address(bytes20(hex"16b8228cd097865d8f5a534b95e42e17d84551b0")); // LITEc
        if (stock == address(bytes20(hex"b200000000000000000000f1a0f91e34892e4718"))) return address(bytes20(hex"2b7ee4623ec6afbc1e587b2668c0ed8f3ff44949")); // LLYc
        if (stock == address(bytes20(hex"b200000000000000000000d2f4cf2f7debb244bb"))) return address(bytes20(hex"743f16ee460ab7401321e7f35c3fd187eff7d711")); // MCDc
        if (stock == address(bytes20(hex"b200000000000000000000e215e9b76ecba02468"))) return address(bytes20(hex"4ae3780242f43ef63c471fb8c2e9d30ec5fd5821")); // MRNAc
        if (stock == address(bytes20(hex"b200000000000000000000ec3c4c7395cc609813"))) return address(bytes20(hex"611ab290422d534d9595b01e648911fefa963137")); // MRVLc
        if (stock == address(bytes20(hex"b20000000000000000000058b8c947e44011dfe6"))) return address(bytes20(hex"67ba8dbedc6d7f93f0f5967aa2420715f1edc756")); // NFLXc
        if (stock == address(bytes20(hex"b20000000000000000000082cd2c7801305808df"))) return address(bytes20(hex"e2935cd42271a31afdedaeebc1e491214202e6b0")); // NOWc
        if (stock == address(bytes20(hex"b200000000000000000000347afba223d7b6b63c"))) return address(bytes20(hex"62b5452e80e50b047dcf6dd3fb6a1d266c678eb5")); // ORCLc
        if (stock == address(bytes20(hex"b2000000000000000000004acdc9a922fcfbcc7f"))) return address(bytes20(hex"20812d6c78d972eea8df85319ec721db1e67b31f")); // SNOWc
        if (stock == address(bytes20(hex"b200000000000000000000efd976d1442314ec82"))) return address(bytes20(hex"17a2011dcdf730f1577ccc8665558041dcac42ee")); // SOXXc
        if (stock == address(bytes20(hex"b200000000000000000000f720c26062bc3067da"))) return address(bytes20(hex"18907cae5a9c7b45f85c5d2e1f7508c27c134f83")); // TTWOc
        if (stock == address(bytes20(hex"b200000000000000000000cae20cb1446462e24c"))) return address(bytes20(hex"10658504d00d3d65610c0fd72a81b6926109117a")); // UBERc
        if (stock == address(bytes20(hex"b2000000000000000000008fde21a1f5c69fec0b"))) return address(bytes20(hex"8468bfd8a3c5bb04c44dabf3329d7902f340b12b")); // WDCc
        return address(0);
    }
}

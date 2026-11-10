//! Integer math wider than 128 bits, for the template checks and the launch
//! liquidity (`settings.rs`). No dependency: a full 128 x 128 multiplication,
//! a 256 x 64 multiplication and a 256 / 128 division are all it takes.

/// An unsigned 256-bit integer: `hi * 2^128 + lo`. Ordered by value (the
/// derived order compares `hi` first, then `lo`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct U256 {
    pub hi: u128,
    pub lo: u128,
}

/// The low 64 bits of a `u128`.
const LOW_64: u128 = (1 << 64) - 1;

impl U256 {
    pub const fn new(hi: u128, lo: u128) -> Self {
        Self { hi, lo }
    }

    pub const fn from_u128(lo: u128) -> Self {
        Self { hi: 0, lo }
    }

    /// The full product `a * b`. Schoolbook multiplication on 64-bit halves;
    /// no step can overflow, for any input (the bounds are on each line).
    pub fn mul_u128(a: u128, b: u128) -> Self {
        let (a1, a0) = (a >> 64, a & LOW_64);
        let (b1, b0) = (b >> 64, b & LOW_64);
        // Each half is below 2^64, so each product is at most
        // (2^64 - 1)^2 = 2^128 - 2^65 + 1.
        let p00 = a0 * b0;
        let p01 = a0 * b1;
        let p10 = a1 * b0;
        let p11 = a1 * b1;
        // p01 + (a number below 2^64) is at most 2^128 - 2^64 - 1.
        let mid = p01 + (p00 >> 64);
        // p10 + (a number below 2^64) is at most 2^128 - 2^64.
        let mid2 = p10 + (mid & LOW_64);
        // The product is below 2^256, so its high half fits.
        Self {
            hi: p11 + (mid >> 64) + (mid2 >> 64),
            lo: (mid2 << 64) | (p00 & LOW_64),
        }
    }

    /// `self * m`, or `None` if the product doesn't fit 256 bits.
    pub fn checked_mul_u64(self, m: u64) -> Option<Self> {
        let m = u128::from(m);
        // lo * m is below 2^192: its high half is below 2^64.
        let low = Self::mul_u128(self.lo, m);
        let hi = self.hi.checked_mul(m)?.checked_add(low.hi)?;
        Some(Self { hi, lo: low.lo })
    }

    /// `floor(self / d)`, or `None` if `d` is 0 or the quotient doesn't fit
    /// 128 bits (that is, unless `self.hi < d`).
    ///
    /// Long division, one bit of `lo` at a time. The remainder stays below
    /// `d`; doubled and with the next bit added it is below `2 * d`, which may
    /// need a 129th bit (`carry`). Then `rem - d` is the true remainder, and
    /// the wrapping subtraction gives exactly it: the lost 2^128 and the
    /// borrow cancel.
    pub fn checked_div_u128(self, d: u128) -> Option<u128> {
        if d == 0 || self.hi >= d {
            return None;
        }
        let mut rem = self.hi;
        let mut lo = self.lo;
        let mut quotient: u128 = 0;
        for _ in 0..u128::BITS {
            let carry = rem >> 127 == 1;
            rem = (rem << 1) | (lo >> 127);
            lo <<= 1;
            quotient <<= 1;
            if carry || rem >= d {
                rem = rem.wrapping_sub(d);
                quotient |= 1;
            }
        }
        Some(quotient)
    }
}

/// `floor(a * b / d)`, or `None` if `d` is 0 or the result doesn't fit 128 bits.
pub fn mul_div_floor(a: u128, b: u128, d: u128) -> Option<u128> {
    U256::mul_u128(a, b).checked_div_u128(d)
}

/// Liquidity of a token-only position holding `amount` base units between
/// `sqrt_min_price` and `sqrt_max_price`, at the bottom of the range, as
/// DAMM v2 computes it from a token amount:
/// `floor(amount * sqrt_min * sqrt_max / (sqrt_max - sqrt_min))`.
/// `None` if the range is empty or the result leaves 128 bits.
pub fn token_only_liquidity(amount: u64, sqrt_min_price: u128, sqrt_max_price: u128) -> Option<u128> {
    let range = sqrt_max_price.checked_sub(sqrt_min_price)?;
    let amount_at_price = u128::from(amount).checked_mul(sqrt_min_price)?;
    mul_div_floor(amount_at_price, sqrt_max_price, range)
}

#[cfg(test)]
mod tests {
    //! The expected values come from Python's integers (computed apart from
    //! this code), plus cross-checks against plain `u128` arithmetic where the
    //! numbers are small enough for it.

    use super::*;

    const MAX: u128 = u128::MAX;

    /// (a, b, hi, lo): a * b = hi * 2^128 + lo.
    const PRODUCTS: &[(u128, u128, u128, u128)] = &[
        (0, 0, 0, 0),
        (1, 1, 0, 1),
        (MAX, MAX, 340_282_366_920_938_463_463_374_607_431_768_211_454, 1),
        (MAX, 1, 0, MAX),
        (18_446_744_073_709_551_616, 18_446_744_073_709_551_616, 1, 0),
        (18_446_744_073_709_551_615, 18_446_744_073_709_551_617, 0, MAX),
        (170_141_183_460_469_231_731_687_303_715_884_105_728, 2, 1, 0),
        (
            340_282_366_841_710_300_967_557_013_907_638_845_441,
            18_446_744_078_004_518_913,
            18_446_744_073_709_551_616,
            340_282_366_841_710_300_967_557_013_911_933_812_737,
        ),
        (
            98_732_270_103_171_270_372_847_963_625_660_684_647,
            126_366_495_971_278_017_176_597_478_063_954_807_945,
            36_664_994_207_961_166_962_419_969_686_182_963_783,
            324_585_170_610_781_668_793_181_077_172_961_422_367,
        ),
        (
            158_485_129_763_617_723_573_127_392_329_265_501_631,
            320_529_322_661_476_206_247_957_202_599_449_145_191,
            149_285_229_660_023_116_113_963_756_642_902_277_803,
            153_545_634_805_910_617_991_588_042_599_007_195_353,
        ),
        (
            126_843_630_608_528_034_920_611_222_819_650_492_027,
            108_370_989_193_756_641_510_783_726_976_814_094_485,
            40_396_362_134_061_002_647_030_574_943_075_760_900,
            76_741_443_159_668_332_807_159_840_239_420_300_695,
        ),
        (
            316_657_051_435_623_419_676_402_267_747_122_957_760,
            54_936_662_576_558_438_369_892_555_174_165_132_652,
            51_122_489_080_512_879_407_785_019_666_327_745_205,
            30_722_884_289_291_094_851_642_039_952_862_711_040,
        ),
        (
            74_025_258_145_653_453_671_751_065_454_082_100_612,
            292_864_000_085_000_404_638_485_870_975_888_257_436,
            63_709_834_288_586_065_181_925_857_115_098_784_034,
            143_219_264_312_790_369_322_273_126_002_520_457_328,
        ),
        (
            29_543_520_085_672_979_870_883_125_599_724_390_687,
            86_179_233_048_102_768_972_759_881_637_899_658_603,
            7_482_132_928_492_488_537_668_665_627_276_793_327,
            78_477_540_962_500_742_719_133_825_475_746_876_149,
        ),
        (
            1_006_604_673_629_539_032_557,
            420_659_813_232_309_387_153_311_341_211_751_378,
            1_244_372_836_122_165_754,
            58_962_774_014_190_909_508_945_104_263_977_935_722,
        ),
        (
            565_084_543_067_919_906_560,
            186_117_210_707_014_588_532_345_953_143_400_339,
            309_072_609_083_752_096,
            123_015_987_574_247_145_501_396_592_905_941_112_064,
        ),
        (
            237_318_510_782_865_158_775,
            106_184_490_741_132_824_490_586_186_930_830_666,
            74_054_807_596_825_793,
            171_534_064_094_402_733_337_216_214_094_310_109_542,
        ),
    ];

    /// (a, b, d, floor(a * b / d) if it fits 128 bits and d != 0).
    const QUOTIENTS: &[(u128, u128, u128, Option<u128>)] = &[
        (0, 0, 1, Some(0)),
        (1, 1, 1, Some(1)),
        (MAX, MAX, MAX, Some(MAX)),
        (MAX, MAX, MAX - 1, None),
        (MAX, 2, 2, Some(MAX)),
        (MAX, 2, 1, None),
        (170_141_183_460_469_231_731_687_303_715_884_105_728, 2, 1, None),
        (
            170_141_183_460_469_231_731_687_303_715_884_105_728,
            2,
            2,
            Some(170_141_183_460_469_231_731_687_303_715_884_105_728),
        ),
        (7, 9, 0, None),
        (18_446_744_073_709_551_616, 18_446_744_073_709_551_616, 1, None),
        (
            18_446_744_073_709_551_616,
            18_446_744_073_709_551_616,
            2,
            Some(170_141_183_460_469_231_731_687_303_715_884_105_728),
        ),
        (10, 10, 3, Some(33)),
        (MAX, 1, MAX, Some(1)),
        // The template's launch liquidity: supply * sqrt_min * max / (max - sqrt_min).
        (
            18_902_287_831_555_877_196_000_000_000_000,
            79_226_673_521_066_979_257_578_248_091,
            79_226_673_520_166_870_313_218_444_415,
            Some(18_902_287_831_770_629_596_802_439_841_552),
        ),
        (
            208_409_141_315_634_316_185_883_179_012_076_928_658,
            20_151_538_008_375_485_433_540_955_341_890_704_256,
            279_368_563_259_038_439_705_871_425_556_763_218_894,
            Some(15_033_061_284_783_005_111_483_431_858_817_783_461),
        ),
        (
            324_687_794_009_783_389_603_469_822_360_698_710_344,
            223_142_302_124_409_672_273_080_189_792_049_870_097,
            235_417_697_685_892_144_959_978_726_947_765_656_266,
            Some(307_757_583_814_740_439_122_190_936_818_361_116_538),
        ),
        (
            257_875_840_408_847_135_765_337_290_827_243_966_916,
            309_183_957_919_863_295_473_794_214_688_038_624_355,
            232_833_151_736_066_272_958_177_077_661_149_098_109,
            None,
        ),
        (
            285_391_292_539_678_298_642_837_791_912_790_060_168,
            326_739_702_295_981_655_983_927_888_508_628_641_683,
            307_255_747_843_405_870_736_523_039_840_925_661_116,
            Some(303_488_760_151_053_239_143_379_016_019_125_842_710),
        ),
        (
            37_546_527_950_604_498_327_600_732_212_467_135_349,
            101_302_665_855_286_816_335_921_547_824_246_486_630,
            334_108_953_236_328_843_803_391_686_295_274_419_067,
            Some(11_384_200_687_120_944_678_489_778_810_190_114_036),
        ),
        (
            204_755_260_129_342_360_944_879_894_041_816_902_008,
            259_624_390_808_831_248_033_094_140_270_650_935_706,
            255_833_327_384_270_263_005_358_983_594_139_484_472,
            Some(207_789_423_760_794_806_983_604_911_468_259_160_629),
        ),
        (
            170_667_383_480_846_465_824_034_546_899_761_726_980,
            325_159_039_614_466_612_617_792_451_514_984_926_245,
            289_175_375_027_379_189_055_603_278_478_882_368_676,
            Some(191_904_454_177_302_380_654_556_820_950_006_231_336),
        ),
        (
            11_516_224_777_066_150_587_245_029_790_944_196_225,
            253_482_615_209_161_816_036_132_289_506_597_485_024,
            268_356_949_712_870_143_423_568_162_532_479_782_677,
            Some(10_877_910_100_523_378_038_484_605_454_272_437_740),
        ),
        (
            808_421_127_895_408_222_672_568_872_294,
            566_186_734_395_555_764_239_614_823,
            28_173_792_397_727_105_405_536_190_531,
            Some(16_246_208_957_527_458_489_540_790_391),
        ),
        (
            1_178_319_666_975_860_938_708_067_091_174,
            614_671_323_295_820_839_859_368_929,
            521_432_383_283,
            None,
        ),
        (
            17_773_557_615_303_074_999_596_016_564,
            232_755_738_288_642_024_687_406_760,
            609_674_101_413,
            None,
        ),
        (
            981_679_676_382_503_820_488_573_357_319,
            997_217_978_623_530_172_132_526_924,
            159_830_979_514_894_073_609_229_174_959_370_188_681,
            Some(6_124_899_099_718_881_557),
        ),
        (
            1_222_743_067_714_583_106_025_022_082_060,
            393_672_469_799_682_307_358_691_068,
            31_049_677_436_452_836_685,
            Some(15_502_907_699_534_268_070_612_854_319_139_424_346),
        ),
        (
            731_859_802_559_639_202_202_948_120_271,
            681_260_256_566_925_999_829_850_907,
            11_620_603_368_643_231_673,
            Some(42_905_431_073_241_452_384_091_872_927_264_500_431),
        ),
    ];

    /// (hi, lo, m, (hi, lo) of the product if it fits 256 bits).
    const SCALED: &[(u128, u128, u64, Option<(u128, u128)>)] = &[
        (0, 0, 0, Some((0, 0))),
        (
            0,
            MAX,
            u64::MAX,
            Some((
                18_446_744_073_709_551_614,
                340_282_366_920_938_463_444_927_863_358_058_659_841,
            )),
        ),
        (
            18_446_744_073_709_551_615,
            MAX,
            u64::MAX,
            Some((
                340_282_366_920_938_463_444_927_863_358_058_659_839,
                340_282_366_920_938_463_444_927_863_358_058_659_841,
            )),
        ),
        (
            18_446_744_073_709_551_616,
            0,
            u64::MAX,
            Some((340_282_366_920_938_463_444_927_863_358_058_659_840, 0)),
        ),
        (1, 0, u64::MAX, Some((18_446_744_073_709_551_615, 0))),
        (MAX, MAX, 1, Some((MAX, MAX))),
        (MAX, MAX, 2, None),
        (170_141_183_460_469_231_731_687_303_715_884_105_728, 0, 2, None),
        (
            752_089_438_720_819_692_747_907_610_164,
            288_579_215_207_618_893_306_865_670_991_239_678_296,
            7_171_028_513_714_801_258,
            None,
        ),
        (
            733_104_900_028_518_861,
            108_333_908_486_197_159_315_359_562_498_285_780_317,
            3_868_792_165_016_353_071,
            Some((
                2_836_230_493_365_430_563_703_825_361_500_055_148,
                231_560_485_554_501_083_767_714_543_507_216_660_755,
            )),
        ),
        (
            1_041_082_896_651_413_819,
            173_569_072_932_050_633_809_181_223_089_620_231_217,
            8_394_042_673_704_621_059,
            Some((
                8_738_894_261_355_985_339_894_785_029_643_985_307,
                89_806_586_760_044_353_591_321_534_663_066_583_187,
            )),
        ),
    ];

    /// A small deterministic generator (splitmix64), for the cross-checks.
    struct Random(u64);

    impl Random {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }

        fn wide(&mut self) -> u128 {
            (u128::from(self.next()) << 64) | u128::from(self.next())
        }
    }

    #[test]
    fn products_match_python() {
        for &(a, b, hi, lo) in PRODUCTS {
            assert_eq!(U256::mul_u128(a, b), U256::new(hi, lo), "{a} * {b}");
            assert_eq!(U256::mul_u128(b, a), U256::new(hi, lo), "{b} * {a}");
        }
    }

    #[test]
    fn quotients_match_python() {
        for &(a, b, d, expected) in QUOTIENTS {
            assert_eq!(mul_div_floor(a, b, d), expected, "{a} * {b} / {d}");
            assert_eq!(mul_div_floor(b, a, d), expected, "{b} * {a} / {d}");
        }
    }

    #[test]
    fn scaling_by_a_u64_matches_python() {
        for &(hi, lo, m, expected) in SCALED {
            let product = U256::new(hi, lo).checked_mul_u64(m);
            assert_eq!(product, expected.map(|(hi, lo)| U256::new(hi, lo)), "({hi}, {lo}) * {m}");
        }
    }

    #[test]
    fn small_numbers_agree_with_plain_arithmetic() {
        let mut random = Random(2026_11_09);
        for _ in 0..20_000 {
            let a = u128::from(random.next());
            let b = u128::from(random.next());
            // Divisors of every size, never 0.
            let d = (random.wide() >> (random.next() % 128)) | 1;
            assert_eq!(U256::mul_u128(a, b), U256::from_u128(a * b));
            assert_eq!(mul_div_floor(a, b, d), Some(a * b / d), "{a} * {b} / {d}");
            let m = random.next();
            assert_eq!(
                U256::from_u128(a).checked_mul_u64(m),
                Some(U256::from_u128(a * u128::from(m)))
            );
        }
    }

    /// For any numbers: the quotient q and the remainder r = a * b - q * d
    /// satisfy 0 <= r < d, checked with the 256-bit operations themselves on
    /// wide inputs (q * d + r is rebuilt and compared with a * b).
    #[test]
    fn wide_divisions_leave_a_remainder_below_the_divisor() {
        let mut random = Random(42);
        let mut divided = 0;
        for _ in 0..20_000 {
            let a = random.wide() >> (random.next() % 100);
            let b = random.wide() >> (random.next() % 100);
            let d = (random.wide() >> (random.next() % 128)) | 1;
            let product = U256::mul_u128(a, b);
            let Some(q) = mul_div_floor(a, b, d) else {
                // Refused only when the quotient needs more than 128 bits.
                assert!(product.hi >= d, "{a} * {b} / {d}");
                continue;
            };
            divided += 1;
            let back = U256::mul_u128(q, d);
            assert!(back <= product, "{a} * {b} / {d}");
            // r = product - back, as a 256-bit subtraction.
            let (lo, borrow) = product.lo.overflowing_sub(back.lo);
            let hi = product.hi - back.hi - u128::from(borrow);
            assert_eq!(hi, 0, "{a} * {b} / {d}");
            assert!(lo < d, "{a} * {b} / {d}");
        }
        assert!(divided > 5_000, "too few divisions fit: {divided}");
    }

    #[test]
    fn the_order_is_by_value() {
        assert!(U256::new(0, MAX) < U256::new(1, 0));
        assert!(U256::new(1, 0) < U256::new(1, 1));
        assert!(U256::new(2, 0) > U256::new(1, MAX));
        assert_eq!(U256::from_u128(7), U256::new(0, 7));
    }

    #[test]
    fn division_by_zero_and_wide_quotients_are_refused() {
        assert_eq!(U256::new(0, 1).checked_div_u128(0), None);
        assert_eq!(U256::new(1, 0).checked_div_u128(1), None);
        assert_eq!(U256::new(5, 0).checked_div_u128(5), None);
        assert_eq!(U256::new(4, MAX).checked_div_u128(5), Some(MAX));
        assert_eq!(U256::new(0, MAX).checked_div_u128(MAX), Some(1));
        assert_eq!(U256::new(MAX - 1, MAX).checked_div_u128(MAX), Some(MAX));
    }
}

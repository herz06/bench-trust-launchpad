# The program's tests that went with DAMM v2, and their twins (step 12, second release)

Written 2026-11-25, while DAMM v2 was taken out of Bench's program (`docs/docs-index.md`, step 12, the second release). Every test of the program that was removed or changed is listed here with where its subject is tested now: a twin is named `file::test` (`anchor/programs/bench/tests/<file>.rs`), and "DAMM v2 only" means the test's subject existed on DAMM v2 alone. "NEW twin" marks a twin written for this release; "STRENGTHENED" one made stricter than the test it replaces.

## Totals

- The nine files that went: **81 tests** (`launch.rs` 18, `withdraw_all.rs` 15, `reseed.rs` 2, `claim_fees.rs` 24, `collect_fees.rs` 10, `damm_stand_in.rs` 7, `drop_simulation.rs` 1, `pull_vectors.rs` 2, `quote_vectors.rs` 2). With a DLMM Pro twin at least as strict: **72**; DAMM v2 only: **9**; left without one: **none**.
- In files that stay (besides `settings.rs`): 8 tests went with the switch or DAMM v2, and 8 were rewritten.
- `tests/settings.rs`: 12 tests reworked: 10 stay (one renamed), 2 had no subject left, 2 are new.
- New tests for this release's program: `tests/retired_tokens.rs` (2), `tests/devnet_accounts.rs` (4, on seven accounts dumped from devnet), and new cases in the reworked tests; each was shown to fail when the rule it guards is taken out of a copy of the program.
- Added after the pass that removed each check of the program once: 4 tests in `tests/top_level.rs` (below).
- The app's unit tests went through the same: of its 1,460 tests that ran on DAMM v2's code, 806 moved to DLMM Pro, 488 have a twin there and 166 tested what only DAMM v2 had.

## tests/launch.rs (18)

- `the_launch_creates_the_pool_locks_the_anchor_and_buys_in_one_instruction` -> `dlmm_launch::both_steps_launch_in_one_transaction` + `dlmm_launch::anyone_can_send_both_steps_and_gets_the_lent_rent_back` + `dlmm_launch::the_pool_carries_the_template_and_is_closed_to_everyone_but_the_program` (the anchor's lock has no twin: DLMM Pro locks nothing).
- `lamports_sent_to_every_future_address_change_nothing` -> `dlmm_launch::lamports_sent_to_every_future_address_can_t_stop_the_launch` (on DLMM Pro they cost calls: the launch then goes in two transactions).
- `the_smallest_trusted_sale_launches` -> `dlmm_launch::trusted_sales_of_every_size_launch_on_the_curve` (0.001 SOL is its first size).
- `the_pool_carries_the_template_and_the_position_its_anchor` -> `dlmm_launch::the_pool_carries_the_template_and_is_closed_to_everyone_but_the_program` (no anchor on DLMM Pro).
- `the_launch_is_logged` -> `dlmm_launch::the_launch_is_recorded_by_two_events_the_program_sends_to_itself` (anchor_liquidity is 0 there).
- `a_token_launches_once` -> `dlmm_launch::a_token_launches_once`.
- `only_a_closed_sale_launches` -> `dlmm_launch::only_a_closed_sale_launches`.
- `a_lapsed_close_doesn_t_launch` -> `dlmm_launch::a_lapsed_close_doesn_t_launch_and_the_next_close_finishes_it`.
- `the_launch_needs_its_settings` -> `dlmm_launch::the_first_step_needs_its_settings` (LaunchSettingsNotSet, as the original: release B renamed DlmmSettingsNotSet to it).
- `the_launch_takes_only_this_token_s_accounts` -> `dlmm_launch::the_first_step_takes_only_this_token_s_and_dlmm_pro_s_own_accounts` + `dlmm_launch::the_second_step_takes_only_the_accounts_the_first_recorded` (for the addresses Bench derives the twins hold that Bench refuses before DLMM Pro is called, without naming the code; each wrong account's exact refusal is in `fixtures/substitutions.txt`, sections dlmm_create_pool and dlmm_launch).
- `the_rent_budget_is_lent_not_spent` -> `dlmm_launch::the_rent_budget_is_lent_not_spent`.
- `lamports_on_the_wrapped_sol_account_stay_out_of_the_swap` -> `dlmm_launch::lamports_on_the_wrapped_sol_account_stay_out_of_the_buy` (NEW twin; the gift is sent between the two steps, the only time it can be there for the buy).
- `a_large_trusted_sale_launches` -> `dlmm_launch::trusted_sales_of_every_size_launch_on_the_curve` (10,000 SOL is its last size, to the base unit; the 236 base units of DAMM v2's range top are DAMM v2's).
- `the_launch_stays_within_the_transaction_limits` -> `dlmm_launch::the_launch_stays_within_the_transaction_limits` + `dlmm_launch::both_steps_launch_in_one_transaction` + `dlmm_launch::lamports_sent_to_every_future_address_can_t_stop_the_launch` (measured 1,292 of 4,096 bytes and 60 of 64 calls for both steps (42 + 18, pinned); with every future address funded, as the original has it, both steps no longer fit one transaction, which the third pins).
- `damm_v2_takes_only_a_dynamic_config`: DAMM v2 only: Bench's DAMM v2 config; launch pools have none.
- `the_config_fixture_names_this_program_s_pda`: DAMM v2 only: the config fixture.
- `the_settings_the_close_and_the_launch_work_together` -> `close_sale::the_settings_the_close_and_the_launch_work_together` (moved here from close_sale.rs as it was; its DLMM Pro form stays there, and walks release B's settings: the template, the treasury, opening).
- `a_token_launches_on_whatever_template_the_program_accepted` -> `dlmm_launch::a_token_launches_on_whatever_template_the_program_accepted` (NEW twin, on the 24 templates of the SDK's vectors the program accepts; moved here from close_sale.rs as it was).

## tests/withdraw_all.rs (15)

- `a_pull_pays_the_owner_everything_and_restarts_the_position` -> `dlmm_pull::a_pull_pays_the_owner_everything_lands_on_the_floor_and_puts_the_tokens_back` (twin now also pins that the approval's counter moved; anchor and RESTART_MARGIN are DAMM v2's).
- `a_pull_needs_the_owner_s_wallet_and_their_passkey` -> `dlmm_pull::a_pull_needs_the_owner_s_wallet_and_their_passkey`.
- `an_approval_works_once_and_only_for_this_pull` -> `dlmm_pull::an_approval_works_once_and_only_for_this_pull` (twin STRENGTHENED: the format code that doesn't match, two signatures, a high S).
- `chrome_s_extra_member_is_accepted` -> `dlmm_pull::chrome_s_extra_member_is_accepted` (NEW twin).
- `a_token_that_isn_t_live_can_t_be_pulled` -> `dlmm_pull::a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_can_t_be_pulled_here` (its first case).
- `the_token_trades_on_after_a_pull_and_can_be_pulled_again` -> `dlmm_pull::the_token_trades_on_after_a_pull_and_every_later_pull_lands_on_the_floor` + `dlmm_outsiders::nobody_can_sell_a_pool_below_its_floor` + `dlmm_outsiders::a_holder_can_sell_a_pulled_pool_exactly_onto_its_floor_and_it_trades_on` (the refusal of a sale on the floor is pinned in the second (DLMM Pro's NotConsumingFullAmountIn in place of PriceRangeViolation), a holder selling against a later buyer's SOL in the third).
- `a_pull_with_nothing_bought_since_the_restart_still_runs` -> `dlmm_pull::a_second_pull_right_away_finds_the_floor_and_only_pays` (no fee of a price drop to claim there: the second pull already pays nothing).
- `every_size_of_launch_pulls_and_restarts` -> `dlmm_pull::every_size_of_launch_pulls_and_lands_on_the_floor` (NEW twin, the same four sizes; the smallest sale's position holds less than twice the pull's order and stays, which the twin pins; the sizes of what was bought later are in dlmm_pull::the_token_trades_on_after_a_pull_and_every_later_pull_lands_on_the_floor).
- `the_pull_fits_one_transaction_with_room_to_spare` -> `dlmm_pull::the_pull_fits_one_transaction` (no room to spare on DLMM Pro: measured 1,605 of 4,096 bytes, 329,267 CU, 50 of 64 calls; the twin holds it to the limits themselves (4,096 bytes, 64 calls) and 400,000 CU).
- `a_payout_an_empty_wallet_can_t_take_waits_for_the_next_pull` -> `dlmm_pull::a_payout_an_empty_wallet_can_t_take_waits_for_the_next_pull`.
- `a_pull_never_depends_on_bench_s_fee_account` -> `dlmm_pull::a_pull_never_depends_on_bench_s_fee_account` (NEW twin, with a sale of 0.003 SOL: the smallest sale's position (0.001 SOL) holds less than twice the pull's order and stays in the pool).
- `lamports_sent_beforehand_can_t_block_a_pull` -> `dlmm_pull::lamports_sent_beforehand_can_t_block_a_pull` + `dlmm_pull::lamports_sent_to_the_addresses_a_pull_creates_can_t_block_it` (NEW twin for the SOL vault's, the token vault's and the wrapped-SOL account's lamports; it also holds that the 12,345 lamports sent to the SOL vault reach the owner).
- `another_token_s_pool_is_refused` -> `dlmm_pull::another_token_s_pool_or_position_is_refused` (NEW twin; WrongDlmmAccount in place of WrongPool and WrongPosition).
- `the_owner_can_pay_for_their_own_pull` -> `dlmm_pull::an_owner_can_pull_alone_with_their_wallet_as_both_accounts` + `dlmm_pull::the_owner_can_pay_for_their_own_pull` (NEW twin for the owner's wallet as both accounts).
- `another_account_in_place_of_bench_s_fee_account_is_refused` -> `dlmm_pull::another_account_in_place_of_bench_s_fee_account_is_refused` (NEW twin; substitution.rs holds it too).

## tests/reseed.rs (2)

- `outside_liquidity_stops_the_drop_at_half_the_vault_and_the_restart_waits`: DAMM v2 only: outside liquidity and a restart owed; a Bench pool on DLMM Pro takes nobody else's liquidity (dlmm_outsiders::nobody_else_can_add_liquidity_or_place_an_order).
- `reseed_needs_a_pending_restart`: DAMM v2 only: reseed.

## tests/claim_fees.rs (24)

- `a_claim_pays_the_owner_and_bench_half_each_and_touches_nothing_else` -> `dlmm_fees::a_claim_pays_the_owner_and_bench_half_each_and_touches_nothing_else`.
- `the_odd_lamport_is_the_owner_s` -> `dlmm_fees::the_odd_lamport_is_the_owner_s`.
- `every_size_of_launch_claims_its_presale_s_fee` -> `dlmm_fees::every_size_of_launch_claims_its_presale_s_fee` (twin STRENGTHENED: each half to the lamport).
- `the_claim_fits_one_transaction_with_room_to_spare` -> `dlmm_fees::the_claims_fit_one_transaction_with_room_to_spare` (twin STRENGTHENED: the size is bound too (measured 1,048 bytes, 66,521 CU, 12 calls)).
- `only_the_owner_claims` -> `dlmm_fees::only_the_owner_claims` (twin STRENGTHENED: the owner named but not signing, what is left untouched, the account Anchor names).
- `the_owner_can_pay_for_their_own_claim` -> `dlmm_fees::the_owner_can_pay_for_their_own_claim` (twin STRENGTHENED: Bench's half arrived, the wrapped-SOL account is gone).
- `a_claim_through_another_program_lands` -> `dlmm_fees::a_claim_and_a_collection_through_another_program_land` (twin STRENGTHENED: what was paid).
- `a_token_that_isn_t_live_has_no_fees_to_claim_or_collect` -> `dlmm_fees::a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_has_no_fees_here` (its first case).
- `another_pool_or_position_is_refused` -> `dlmm_fees::another_token_s_pool_or_position_is_refused` (NEW twin; an outsider's position can't exist on DLMM Pro).
- `a_claim_with_nothing_to_pay_is_refused` -> `dlmm_fees::a_claim_with_nothing_to_pay_is_refused` (twin STRENGTHENED: nothing moved, and a trade brings fees again).
- `an_empty_wallet_is_paid_only_once_its_share_reaches_the_rent_minimum` -> `dlmm_fees::a_claim_an_empty_wallet_can_t_take_leaves_the_fees_in_the_position` + `dlmm_fees::an_empty_wallet_is_paid_only_once_its_share_reaches_the_rent_minimum` (NEW twin with the same buys (150 and 30 times the rent minimum)).
- `without_a_treasury_a_small_half_goes_to_the_owner` -> `dlmm_fees::without_a_treasury_a_small_half_can_t_be_collected_and_goes_to_the_owner_on_a_claim` + `dlmm_fees::without_a_treasury_a_half_worth_an_account_creates_it` (twin STRENGTHENED, and a NEW one for the half that creates the account).
- `a_claim_pays_a_pull_s_payout_that_waited` -> `dlmm_fees::a_claim_pays_a_pull_s_payout_that_waited` (twin STRENGTHENED: the refusal while only the payout waits, both amounts to the lamport).
- `lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_claim` -> `dlmm_fees::lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_claim` (twin REWRITTEN to the same three gifts and amounts).
- `a_claim_and_a_pull_together_pay_what_a_pull_alone_pays` -> `dlmm_fees::a_claim_and_a_pull_together_pay_what_a_pull_alone_pays` (twin STRENGTHENED: a sale among the trades, no fees left for the pull, the same pool afterwards).
- `an_approval_made_before_a_claim_still_pulls_after_it` -> `dlmm_fees::an_approval_made_before_a_claim_still_pulls_after_it` (NEW twin; after a pull there is nothing to claim on DLMM Pro, and it says so).
- `with_an_outsider_s_position_a_claim_takes_only_the_program_s_share`: DAMM v2 only: outside liquidity.
- `fees_stay_claimable_and_collectable_while_a_restart_is_owed`: DAMM v2 only: a restart owed, reseed.
- `another_account_in_place_of_bench_s_fee_account_is_refused` -> `dlmm_fees::another_account_in_place_of_bench_s_fee_account_is_refused` (NEW twin, for the claim and the collection).
- `an_owner_can_t_claim_another_token_s_fees` -> `dlmm_fees::an_owner_can_t_claim_another_token_s_fees` (NEW twin; it names the account Anchor refuses).
- `the_pool_the_record_and_the_token_state_are_read_only` -> `dlmm_fees::the_records_the_token_state_and_the_tick_arrays_are_read_only` (NEW twin; the pool is writable on DLMM Pro (its fee count writes it), which the twin pins and explains).
- `a_collection_and_a_claim_in_one_transaction_pay_what_one_claim_pays` -> `dlmm_fees::a_collection_and_a_claim_in_one_transaction_pay_what_one_claim_pays` (NEW twin).
- `a_claim_and_a_pull_in_one_transaction_pay_what_a_pull_alone_pays` -> `dlmm_fees::a_claim_and_a_pull_in_one_transaction_pay_what_a_pull_alone_pays` (NEW twin; 60 of 64 calls).
- `an_empty_wallet_is_paid_at_exactly_the_rent_minimum_and_not_a_lamport_below` -> `dlmm_fees::an_empty_wallet_is_paid_at_exactly_the_rent_minimum_and_not_a_lamport_below` (NEW twin).

## tests/collect_fees.rs (10)

- `anyone_collects_bench_s_half_and_the_owner_s_half_waits` -> `dlmm_fees::anyone_collects_bench_s_half_and_the_owner_s_half_waits` (twin STRENGTHENED: the owner isn't named, one signer, no token or pull state moved, Bench's payer untouched).
- `bench_s_payer_collects_for_the_fee_alone` -> `dlmm_fees::bench_s_payer_collects_for_the_fee_alone` (NEW twin).
- `the_collection_fits_one_transaction_with_room_to_spare` -> `dlmm_fees::the_claims_fit_one_transaction_with_room_to_spare` (twin STRENGTHENED: the size is bound too (measured 951 bytes, 63,886 CU, 11 calls)).
- `a_collection_through_another_program_lands` -> `dlmm_fees::a_claim_and_a_collection_through_another_program_land` (twin STRENGTHENED: Bench's half and what waits).
- `the_owner_s_next_claim_pays_what_waited_and_their_half_of_newer_fees` -> `dlmm_fees::the_owner_s_next_claim_pays_what_waited_and_their_half_of_newer_fees` + `dlmm_fees::several_collections_in_a_row_add_up_for_the_owner` (the claim with no new fees is in the second).
- `several_collections_in_a_row_add_up_for_the_owner` -> `dlmm_fees::several_collections_in_a_row_add_up_for_the_owner` (NEW twin).
- `a_collection_and_a_pull_together_pay_what_a_pull_alone_pays` -> `dlmm_fees::a_collection_and_a_pull_together_pay_what_a_pull_alone_pays` (twin STRENGTHENED: a sale among the trades, the owner's half waited, no fees left for the pull).
- `a_collection_that_brings_bench_nothing_is_refused` -> `dlmm_fees::a_collection_that_brings_bench_nothing_is_refused` (NEW twin).
- `without_a_treasury_a_small_half_can_t_be_collected` -> `dlmm_fees::without_a_treasury_a_small_half_can_t_be_collected_and_goes_to_the_owner_on_a_claim` + `dlmm_fees::without_a_treasury_a_half_worth_an_account_creates_it` (twin STRENGTHENED, and a NEW one for the half that creates the account).
- `lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_collection` -> `dlmm_fees::lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_collection` (NEW twin).

## tests/damm_stand_in.rs (7)

- `a_stand_in_that_moves_nothing_lets_the_pull_land` -> `dlmm_stand_in::a_stand_in_that_breaks_nothing_lets_the_pull_land`.
- `a_fee_claim_that_takes_a_token_is_refused` -> `dlmm_stand_in::a_fee_claim_that_takes_a_token_is_refused` (DlmmTookTooMuch).
- `a_removal_that_takes_a_token_is_refused` -> `dlmm_stand_in::a_removal_that_takes_a_token_is_refused`.
- `a_sale_that_takes_more_than_it_was_offered_is_refused` -> `dlmm_stand_in::a_sale_that_takes_more_than_it_was_offered_is_refused` (its reseed half is DAMM v2's).
- `a_sale_that_takes_sol_is_refused` -> `dlmm_stand_in::a_sale_that_takes_sol_is_refused`.
- `a_restart_that_takes_sol_is_refused` -> `dlmm_stand_in::an_add_that_takes_sol_is_refused` (the restart is the tokens going back in).
- `pool_prices_out_of_order_are_refused`: DAMM v2 only: the three prices of DAMM v2's pool and `UnexpectedPoolPrices`, which only DAMM v2's pull reads; what Bench reads of a DLMM Pro pool is held by dlmm_stand_in::a_live_pool_that_isn_t_what_bench_created_is_refused_before_anything_is_called, and a price below the floor is deliberately not refused there (dlmm_stand_in::a_price_below_the_floor_blocks_neither_a_pull_nor_a_claim).

## tests/drop_simulation.rs (1)

- `price_from_launch_to_pull_and_after`: DAMM v2 only: a simulation of DAMM v2's price drop, ignored in `cargo test`.

## tests/pull_vectors.rs (2)

- `pull_vectors_are_current` -> `dlmm_vectors::dlmm_vectors_are_current` (its recorded pulls, which the app's `pullLamports` is held to; the DAMM v2 formula's own cases (a restart owed, a disabled pool) are DAMM v2's).
- `the_formula_s_arithmetic_agrees_with_the_program_s`: DAMM v2 only: holds this file's own copy of DAMM v2's formula to `bench::math`, which src/math.rs and src/properties.rs test.

## tests/quote_vectors.rs (2)

- `quote_vectors_are_current` -> `dlmm_vectors::dlmm_vectors_are_current` (its recorded trades and refusals, which the app's DLMM Pro quote is held to).
- `the_fee_follows_the_clock_only_136_years_after_the_launch` -> `dlmm_launch::the_fee_follows_the_clock_only_136_years_after_the_launch` (NEW twin, buys and sales to the lamport; before its activation point DLMM Pro doesn't refuse a trade as DAMM v2 does, it charges the floor fee, which the twin pins).

## Tests in files that stay, which went with DAMM v2 or changed

- `amm_kind::accounts_keep_their_size_and_read_as_damm_v2`: rewritten as `amm_kind::accounts_keep_their_size_and_a_new_record_says_dlmm_pro`: the sizes 362 and 191, and a fresh `Global`'s retired bytes all zero, on a token launched on DLMM Pro (no DAMM v2 launch exists any more).
- `amm_kind::the_bytes_are_where_the_layout_puts_them`: stays, rewritten: offsets 345 (`retired_switch`), 172 to 248 (`retired`) and 140 (`amm`), both ways (bytes written into the account read as the fields; the fields written with `Launchpad::rewrite` land on those bytes); nothing else moves.
- `amm_kind::a_launch_runs_only_while_new_launches_go_to_damm_v2`: DAMM v2 only: the switch.
- `amm_kind::a_live_token_isnt_touched_by_the_switch`: gone with the switch. What it held that still has a subject (nothing reads the old switch byte) is `amm_kind::nothing_reads_the_retired_bytes` (NEW): with the retired bytes and the old switch at devnet's values, and at 0, 2 and 255, tokens close, launch, are claimed, collected and pulled as anywhere.
- `amm_kind::damm_v2_instructions_take_only_a_token_on_damm_v2`: DAMM v2 only: DAMM v2's four instructions. The DLMM Pro ones' refusal of a record that isn't theirs, with nothing moving: `retired_tokens::a_retired_record_is_refused_by_every_instruction_that_touches_a_pool_and_nothing_moves` (NEW).
- `sequences::random_sequences_keep_every_invariant`: stays, unchanged: its world (`Launchpad::new`) no longer sets DAMM v2's config and template, because `open_launches` no longer asks for them. Run with its default seed and three others (below).
- `dlmm_launch::the_switch_decides_both_steps`: DAMM v2 only: the switch.
- `dlmm_launch::a_token_caught_between_the_steps_can_still_launch_on_damm_v2`: DAMM v2 only: the switch.
- `dlmm_launch::a_token_launches_once`: stays, lost its two lines on DAMM v2's launch.
- `dlmm_launch::a_template_that_no_longer_matches_stops_the_first_step`: its subject (the stale-template check) is gone with `DlmmTemplateStale`; rewritten as `dlmm_launch::a_template_changed_while_a_sale_is_closed_is_the_one_its_pool_takes` (NEW subject: the first step takes the template as it is when it runs).
- `dlmm_launch::the_first_step_needs_its_settings`: stays: `LaunchSettingsNotSet` in place of `DlmmSettingsNotSet`.
- `dlmm_pull::a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_can_t_be_pulled_here` and `dlmm_fees::a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_has_no_fees_here`: stay, rewritten: the DAMM v2 token and the hybrid are written with `Launchpad::retire_to_damm_v2` (review, section 2); their DAMM v2 halves (DAMM v2's own pull and claims of those tokens, and of a DLMM Pro token) are DAMM v2 only.
- `dlmm_settings::the_switch_moves_to_dlmm_pro_only_once_it_can_launch_there`, `dlmm_settings::the_switch_knows_two_amms_and_one_admin`, `dlmm_settings::the_switch_doesn_t_move_to_dlmm_pro_on_a_template_for_another_starting_market_cap`: the switch. The one case with a subject left (the settings it reads are the program's own account: a copy at another address is refused) is in `settings::the_switches_read_only_the_program_s_own_template` (NEW), for `freeze_template` and `open_launches`.
- `dlmm_settings::the_template_needs_a_starting_market_cap_and_ends_with_the_freeze`: its first half had no subject left (the template takes M0 itself now); rewritten as `dlmm_settings::the_template_ends_with_the_freeze`.
- `dlmm_settings::a_template_that_doesn_t_follow_from_the_starting_market_cap_is_refused`: stays, gains the starting price's cases (one below, one above, the floor's price, no M0, M0 a lamport off, M0 on the grid), and reports every case that went otherwise, not just the first.
- `substitution::every_wrong_account_is_refused_by_whoever_checks_it`: stays: 28 instructions; 8 sections gone, 5 changed (below).

## tests/settings.rs (12): reworked for the one template instruction and the two switches

- `a_fresh_global_has_no_launch_settings`: stays, rewritten: no template account; the retired bytes and the old switch zero.
- `a_global_from_before_step_5_reads_as_unset_unfrozen_and_closed`: stays, rewritten: the switches fail on the missing template account (Anchor, 3012); the template, the treasury, then open.
- `only_the_admin_changes_the_launch_settings`: stays, lost `set_damm_config` and `set_template`; `set_dlmm_template`, `freeze_template` and `open_launches` refuse a stranger and Bench's payer (`NotAdmin`) once a template exists; the admin's signature is needed.
- `the_damm_config_is_bench_s_dedicated_config`: **no subject left** (DAMM v2's config).
- `the_damm_config_must_be_damm_v2_s_and_name_our_pda`: **no subject left** (DAMM v2's config).
- `the_template_follows_from_the_starting_market_cap`: stays, rewritten: 9 of Python's 10 starting market caps and their exact starting prices, through `set_dlmm_template` at tick spacing 32, with the floors and floor steps of the app's arithmetic (`DlmmTemplateSet` logged; the starting price is checked, not stored). 2 lamports is no template any more (its floor is worth a lamport, whose step doesn't fit 32 bits), which the test pins. DAMM v2's stored price and launch liquidity have no subject.
- `a_starting_price_or_fee_step_that_doesn_t_follow_is_refused`: stays, rewritten: for each of the 9: the price one above and below, the floor's price in its place, the step one above and below, no M0 (with the price, and with none), M0 a lamport higher and lower; zero and absurd values; each refused with `InvalidDlmmTemplate`, all reported.
- `the_starting_market_cap_stays_below_the_fee_floor_s`: stays, rewritten for M0's own fee step (`has_fee_step`; a review of the program change found that a starting market cap just above the last fee step was taken): the largest M0 with a step of its own (97,867,749,250,274 lamports) is accepted at tick spacings 256 and 128 (floor tick 15,360, step 1); a lamport more, and 98,000 SOL, with the same floor and step, are refused (the review's case); at 32 that M0 has no template (its floor rounds up); 98,240 SOL and beyond refused.
- `the_template_can_change_until_it_s_frozen_and_never_after`: stays, rewritten; its case "the config can still be set after the freeze" had no subject left.
- `freezing_needs_a_template`: stays, rewritten: Anchor's 3012 before any template; `LaunchSettingsNotSet` for a template account that holds none (only writing the account by hand leads there), for both switches.
- `launches_open_once_the_config_the_template_and_the_treasury_are_set`: renamed `launches_open_once_the_template_and_the_treasury_are_set`; the config's cases had no subject left; the template without a treasury: `TreasuryNotSet`.
- `launches_can_t_be_closed_again`: stays, rewritten: `set_damm_config` gone from the instructions that leave the switch on (`set_treasury` added); the bytes after the two switches are the retired ones, zero.
- NEW: `before_any_template_both_switches_fail_on_the_missing_account_for_anyone` and `the_switches_read_only_the_program_s_own_template`.

## Added after the check-removal pass

The pass over the whole program (`docs/docs-index.md`, step 12, the second release) found that only a key's registration had been sent through another program in a test, although every key change runs only at the top level of a transaction. Four tests now send the others the same way (`tests/top_level.rs`), each refused with `NotTopLevel` and nothing changed, and sent directly, landing:

- `top_level::a_key_addition_through_another_program_is_refused`
- `top_level::a_key_removal_through_another_program_is_refused`
- `top_level::a_recovery_start_through_another_program_is_refused`
- `top_level::a_recovery_cancel_through_another_program_is_refused`

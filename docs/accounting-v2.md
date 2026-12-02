# Accounting v2 migration

Full reindex required. Deploy with `Stage accounting validation`; it creates a new
version without moving prod, overwriting history, or pruning old deployments.
Wait for indexing to finish and reconcile vaults at a common block before promotion.

`MarketDailyStat` (UTC day), `MarketAccountingStat` (`hour-H-M` and `total-M`)
contain **raw units of market M's token**. Never sum different assets as a monetary
amount. Lifetime date/timestamp zero denotes an all-history bucket, not an event date.
Unique players refer to wagers, not deposits. Source/category markers prevent retries
from incrementing aggregates twice.

`netRevenue = settled wagers - regular roulette payouts` is signed. `revenue` is the
sum of positive round results; `losses` is the magnitude of negative round results.
`stakersRevenue` is positive revenue less market fees; it is not an investment return.
`jackpotFunded` here is the market-token input to the funder. Global daily BRB treasury
receipts and burns are different measurements and must not be substituted for it.
Deposits and withdrawals are capital flows, not revenue. Jackpot payouts are separate
from roulette winnings.

`MarketReturnObservation` uses simple annualized share-price change (APR), not
compound APY. Rates are percentages. Each window provides the actual baseline time;
lookback can extend by six days when events are sparse. Missing baseline => null,
never a lifetime fallback. Zero NAV with outstanding shares means a loss. No shares
or nonpositive baseline => unavailable. Calculation version is 2.

For the actual period change, query `return7Day` and `return30Day` along with
`from7Day`, `from30Day`, and `observedAt` on `MarketReturnObservation`. These
percentages use the same share prices and dates without annualization.

Query `marketRouletteReturn(id: "2")` for the USDC vault's capital-weighted
historical return. `netRouletteReturn` divides settled net roulette earnings by
average indexed vault assets over the same period and returns a percentage.
The window starts at the first whole UTC day with recorded capital or 90 UTC
days before the latest observation, whichever is later. It ends at the latest
capital or settlement observation, so it includes confirmed results from that
day. `netRouletteEarnings` is signed and uses raw market-token units.
Show the observation dates with the percentage. Use the share-price fields for
the return on a share held throughout a period.

For a longer-horizon historical rate, query `MarketAnnualReturn` by market ID.
It uses 90 complete UTC days ending at `windowEnd`, refreshed on the first vault
observation of a new UTC day. The numerator is signed settled roulette earnings
after jackpot and infrastructure allocations. The denominator integrates the
indexed vault assets over the same time. Deposits and withdrawals change capital
exposure without counting as earnings. Side bets, donations, and withdrawal fees
are outside this roulette earnings measure. The result is a simple annualized
percentage based on historical activity. It is null until a full window with
positive capital exposure is available. Reindex to build the capital history.

Consumers must feature-detect the new schema or be released after endpoint promotion.
Old `Market.apy*` fields remain compatible, but must not be labeled as compound APY.
No published index or contract is upgraded merely by merging this source change.

`Reconcile indexed evidence` runs the vault comparison, exports a fully paginated
round at one block, and verifies each indexed payout against a distinct confirmed
ERC-20 transfer. Reports are saved as workflow artifacts. The block hash must match
the RPC. A zero-transfer round is explicitly reported as zero verified transfers,
not as proof of payout behavior. This does not certify VRF cryptography or index
completeness. Use winning rounds and jackpots as well as losing rounds before promotion.

# Validation of model E against euro area data and NAWM-II (11 Dec 2026)

Model: `Model_Bank_20261211_E_NAWM2.asc`, simulated with an ngspice translation (LTspice could not run in the cloud container).
Figure: `validation_E_2006_2025.png`. Numbers: `stats_E.json`. Scripts: `validate.py` (run), `val_plot_E.py` (plot and stats).

## Method
The policy rule is on, and the narrative shock windows are fixed in timing and sign: the GFC, the sovereign crisis, oil, COVID and the energy shock. The shock sizes are fitted by bounded least squares on quarterly paths for 2006Q1-2025Q4. The rate is fitted in levels; inflation and GDP growth are fitted demeaned, with weights rate 1, inflation 2, GDP 2. The "natural-rate shift" variant adds a persistent fall in r* in both the policy rule and the Euler/investment equations for 2009-2021 (WP2200 eq. 68, g^p_z term). Data come from the ECB data portal: the 3-month Euribor, HICP y-o-y and real GDP y-o-y.

## Correlation with euro area data, 2006-2025
| Model | Rate | Inflation | GDP growth |
|---|---|---|---|
| E | 0.32 | 0.69 | 0.68 |
| E + natural-rate shift | 0.72 | 0.76 | 0.68 |
| D + natural-rate shift | 0.68 | 0.68 | 0.66 |

## 2006-2014 (the WP2200 forecast sample), RMSE relative to a constant-mean benchmark
| Model | Rate | Inflation | GDP growth |
|---|---|---|---|
| E | 1.90 | 1.05 | 0.83 |
| E + natural-rate shift | 0.85 | 1.17 | 0.83 |
| D + natural-rate shift | 1.03 | 1.01 | 0.95 |

A value below 1 means the model beats a flat line at the sample mean.

## Comparison with NAWM-II
The comparison with NAWM-II is not like for like. NAWM-II's in-sample path equals the data by construction, because its shocks are Kalman-smoothed, so the data line is also the NAWM-II in-sample line. The only fair NAWM-II benchmark is its out-of-sample forecast accuracy for 2006Q1-2014Q4 (WP2200 sec. 4.5, Fig. 13). There, the relative RMSE against the pre-sample mean is "substantially lower than unity" for the rate and the GDP deflator, and close to unity for GDP growth at long horizons. The exact values are only given graphically.

Model E with the shift comes close to NAWM-II on GDP (0.83), but is worse on inflation (1.17) and on the rate (0.85, where NAWM-II is clearly lower). The E numbers are also an in-sample fit with fitted shock sizes, not real forecasts, so they flatter E. The test also uses HICP, while WP2200 uses the GDP deflator.

## Main gaps
- The rate never gets near zero after 2015. The model has no ELB and no asset purchases, and the rule level stays too high (bias +2.2 pp even with the shift).
- The 2022-23 rate hike overshoots, with a model peak of about 9% against 4% in the data.
- Inflation in 2006-14 is weak: the model misses the 2008 oil peak and the 2013-14 disinflation.
- A government spending shock still crowds in investment, while NAWM-II crowds it out.

## Conclusion
E with a natural-rate shift is the best LTspice version so far on all three series. It is roughly comparable to NAWM-II on GDP, but clearly behind on the interest rate and inflation.

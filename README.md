# Smart Money Tracker

A self-updating website that tracks where big players are putting money in Indian equities, built from the Excel method in *"Catch Big Moves by Stock Operators using Data Analysis"*.

- **Sector flows**: FPI net investment and assets under custody by sector, every fortnight (NSDL)
- **Stock scanner**: delivery %, Action (quantity per trade), zone and open interest for every liquid NSE stock, classified with the *Delivery + Action = Result* rules (Jackpot, Accumulation, Breakout/Speculative)
- **Stock analysis**: the day-by-day "Analysis" sheet for any F&O stock, with the 1/3/5/7/10-day averages block, Opportunity flags and Long/Short Buildup logic

Read **[guide.html](guide.html)** for how to use it to spot smart money early.

## How it works

| Piece | What it does |
|---|---|
| `index.html`, `assets/` | Static site served by GitHub Pages (no build step) |
| `scripts/fetch_data.py` | Downloads NSDL and NSE files and writes `data/*.json` |
| `.github/workflows/update-data.yml` | Runs the script at 7:40 pm and 10:40 pm IST on weekdays and commits the data |

Run it by hand from **Actions → Update market data → Run workflow**, or locally:

```bash
pip install -r requirements.txt
python scripts/fetch_data.py          # 60 sessions of stock history
python -m http.server 8000            # then open http://localhost:8000
```

Data: NSDL FPI fortnightly sector report; NSE bhavcopy with delivery, combined OI and Nifty 500 list. Educational tool, not investment advice.

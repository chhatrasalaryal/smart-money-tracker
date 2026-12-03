#!/usr/bin/env python3
"""
Smart Money Tracker - data builder.

Rebuilds the JSON files the website reads, from free public sources:

  1. NSDL  - fortnightly sector-wise FPI (foreign investor) investment
             -> data/fpi_sectors.json      ("where big money is flowing")
  2. NSE   - daily bhavcopy with delivery  (sec_bhavdata_full_DDMMYYYY.csv)
             -> delivery %, "Action" (quantity per trade), VWAP
  3. NSE   - combined open interest         (combineoi_DDMMYYYY.zip)
             -> OI, OI change, build-up logic for F&O stocks
  4. NSE   - Nifty 500 list (sector of each stock)

Outputs:
  data/fpi_sectors.json   sector AUC + net investment history (equity, Rs crore)
  data/stocks.json        last N sessions, per F&O stock (the "Analysis" sheet)
  data/scan.json          latest session, every liquid EQ stock (the scanner)
  data/meta.json          run info / data freshness

Run:  python scripts/fetch_data.py            (default 60 sessions)
      python scripts/fetch_data.py --days 30
Raw downloads are cached in .cache/ so re-runs are fast.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import re
import sys
import time
import zipfile
from pathlib import Path

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
CACHE = ROOT / ".cache"
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": UA, "Accept": "*/*",
                        "Accept-Language": "en-US,en;q=0.9"})

NSDL_BASE = "https://www.fpi.nsdl.co.in/web"
NSDL_LIST = NSDL_BASE + "/Reports/FPI_Fortnightly_Selection.aspx"
NSE_ARCH = "https://nsearchives.nseindia.com"
MIN_TURNOVER_LACS = 500.0      # scanner universe: turnover >= Rs 5 crore that day
LOG: list[str] = []


def log(msg: str) -> None:
    print(msg, flush=True)
    LOG.append(msg)


def get(url: str, tries: int = 3, timeout: int = 40, referer: str | None = None):
    headers = {"Referer": referer} if referer else {}
    last = None
    for i in range(tries):
        try:
            r = SESSION.get(url, timeout=timeout, headers=headers)
            if r.status_code == 404:
                return None
            if r.status_code == 200 and r.content:
                return r
            last = f"HTTP {r.status_code}"
        except requests.RequestException as e:  # noqa: PERF203
            last = str(e)
        time.sleep(1.5 * (i + 1))
    log(f"  ! failed {url}: {last}")
    return None


def cached(name: str, url: str, referer: str | None = None, binary=False):
    """Download once, keep in .cache. Returns bytes/str or None."""
    CACHE.mkdir(exist_ok=True)
    p = CACHE / name
    if p.exists() and p.stat().st_size > 0:
        return p.read_bytes() if binary else p.read_text(encoding="utf-8", errors="replace")
    if (CACHE / (name + ".404")).exists():
        return None
    r = get(url, referer=referer)
    if r is None:
        return None
    if r.status_code == 404:
        (CACHE / (name + ".404")).touch()
        return None
    p.write_bytes(r.content)
    return r.content if binary else r.content.decode("utf-8", errors="replace")


def num(s):
    if s is None:
        return None
    s = str(s).replace(",", "").strip()
    if s in ("", "-", "NA", "N.A.", "nan"):
        return None
    try:
        v = float(s)
        return None if math.isnan(v) else v
    except ValueError:
        return None


# --------------------------------------------------------------------------
# 1. NSDL fortnightly sector data
# --------------------------------------------------------------------------
MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}


def report_date(fname: str):
    m = re.search(r"_([A-Za-z]+?)(\d{1,2})(\d{4})\.html", fname)
    if not m:
        return None
    mon = MONTHS.get(m.group(1)[:3].lower())
    if not mon:
        return None
    try:
        return dt.date(int(m.group(3)), mon, int(m.group(2)))
    except ValueError:
        return None


def parse_nsdl_report(html: str):
    """Return {sector: (auc_end, net_last_fortnight)} for equity, Rs crore.

    Each report has 8 column groups: AUC start (INR, USD), net inv. fortnight-1
    (INR, USD), net inv. fortnight-2 (INR, USD), AUC end (INR, USD). Every group
    has the same number of sub-columns (Equity first), so group g starts at
    2 + width*g, where width = (row_len - 2) / 8.
    """
    soup = BeautifulSoup(html, "lxml")
    out = {}
    for tr in soup.find_all("tr"):
        cells = [c.get_text(" ", strip=True) for c in tr.find_all(["td", "th"])]
        if len(cells) < 34:
            continue
        sr, name = cells[0].strip(), re.sub(r"\s+", " ", cells[1]).strip()
        if not (sr.isdigit() or "grand total" in name.lower()):
            continue
        w = (len(cells) - 2) / 8
        if w != int(w):
            continue
        w = int(w)
        auc_end = num(cells[2 + w * 6])
        net_last = num(cells[2 + w * 4])
        if "grand total" in name.lower():
            name = "Grand Total"
        out[name] = (auc_end, net_last)
    return out


def build_fpi(since=dt.date(2022, 4, 30)):
    log("NSDL: reading report list")
    r = get(NSDL_LIST)
    if r is None:
        log("NSDL: list page unavailable - keeping existing fpi_sectors.json")
        return None
    soup = BeautifulSoup(r.text, "lxml")
    sel = soup.find("select")
    files = []
    for o in (sel.find_all("option") if sel else []):
        v = (o.get("value") or "").strip()
        if "Fortnightly_Sector" not in v:
            continue
        d = report_date(v)
        if d and d >= since:
            files.append((d, v.replace("~", NSDL_BASE)))
    files.sort()
    log(f"NSDL: {len(files)} reports since {since}")
    rows = []
    for d, url in files:
        # reports for past fortnights never change -> cache them; always refresh latest 2
        name = "nsdl_" + url.rsplit("/", 1)[-1]
        if (d, url) in files[-2:]:
            (CACHE / name).unlink(missing_ok=True)
        html = cached(name, url, referer=NSDL_LIST)
        if not html:
            continue
        data = parse_nsdl_report(html)
        if len(data) < 10:
            log(f"  ! could not parse {url}")
            continue
        rows.append((d, data))
    if not rows:
        return None
    sectors = []
    for _, data in rows:
        for s in data:
            if s not in sectors:
                sectors.append(s)
    sectors = [s for s in sectors if s != "Grand Total"] + ["Grand Total"]
    out = {
        "source": "NSDL fortnightly sector-wise FPI investment (equity, Rs crore)",
        "dates": [d.isoformat() for d, _ in rows],
        "sectors": sectors,
        "auc": {s: [data.get(s, (None, None))[0] for _, data in rows] for s in sectors},
        "net": {s: [data.get(s, (None, None))[1] for _, data in rows] for s in sectors},
    }
    log(f"NSDL: latest fortnight {out['dates'][-1]}")
    return out


# --------------------------------------------------------------------------
# 2/3. NSE daily files
# --------------------------------------------------------------------------
def nse_bhav(d: dt.date):
    tag = d.strftime("%d%m%Y")
    txt = cached(f"bhav_{tag}.csv", f"{NSE_ARCH}/products/content/sec_bhavdata_full_{tag}.csv",
                 referer="https://www.nseindia.com/")
    if not txt or "SYMBOL" not in txt[:200].upper():
        return None
    rdr = csv.reader(io.StringIO(txt))
    hdr = [h.strip().upper() for h in next(rdr)]
    ix = {h: i for i, h in enumerate(hdr)}
    need = ["SYMBOL", "SERIES", "CLOSE_PRICE", "PREV_CLOSE", "TTL_TRD_QNTY", "NO_OF_TRADES"]
    if any(n not in ix for n in need):
        log(f"  ! bhavcopy {tag}: unexpected header {hdr}")
        return None
    out = {}
    for row in rdr:
        if len(row) < len(hdr):
            continue
        g = lambda k: row[ix[k]].strip() if k in ix else ""  # noqa: E731
        if g("SERIES") not in ("EQ", "BE", "BZ", "SM", "ST"):
            continue
        qty, trades = num(g("TTL_TRD_QNTY")), num(g("NO_OF_TRADES"))
        out[g("SYMBOL")] = {
            "series": g("SERIES"),
            "o": num(g("OPEN_PRICE")), "h": num(g("HIGH_PRICE")), "l": num(g("LOW_PRICE")),
            "c": num(g("CLOSE_PRICE")), "pc": num(g("PREV_CLOSE")), "vwap": num(g("AVG_PRICE")),
            "qty": qty, "trades": trades, "to": num(g("TURNOVER_LACS")),
            "dq": num(g("DELIV_QTY")), "dp": num(g("DELIV_PER")),
        }
    return out


def nse_oi(d: dt.date):
    """Combined OI (all F&O, futures-equivalent) per symbol. Falls back to the
    UDiFF F&O bhavcopy (sum of stock-futures OI) when combineoi is missing."""
    tag = d.strftime("%d%m%Y")
    raw = cached(f"combineoi_{tag}.zip", f"{NSE_ARCH}/archives/nsccl/mwpl/combineoi_{tag}.zip",
                 referer="https://www.nseindia.com/", binary=True)
    if raw:
        try:
            z = zipfile.ZipFile(io.BytesIO(raw))
            name = [n for n in z.namelist() if n.lower().endswith(".csv")][0]
            txt = z.read(name).decode("utf-8", errors="replace")
            rdr = csv.reader(io.StringIO(txt))
            hdr = [h.strip().lower() for h in next(rdr)]
            si = next(i for i, h in enumerate(hdr) if "symbol" in h)
            oi_cols = [i for i, h in enumerate(hdr) if "open interest" in h]
            mi = next((i for i, h in enumerate(hdr) if h == "mwpl"), None)
            out = {}
            for row in rdr:
                if len(row) <= max([si] + oi_cols):
                    continue
                out[row[si].strip()] = {"oi": num(row[oi_cols[0]]),
                                        "mwpl": num(row[mi]) if mi is not None else None}
            if out:
                return out
        except Exception as e:  # noqa: BLE001
            log(f"  ! combineoi {tag}: {e}")
    ymd = d.strftime("%Y%m%d")
    raw = cached(f"fo_udiff_{ymd}.zip",
                 f"{NSE_ARCH}/content/fo/BhavCopy_NSE_FO_0_0_0_{ymd}_F_0000.csv.zip",
                 referer="https://www.nseindia.com/", binary=True)
    if not raw:
        return None
    try:
        z = zipfile.ZipFile(io.BytesIO(raw))
        txt = z.read(z.namelist()[0]).decode("utf-8", errors="replace")
        out = {}
        for row in csv.DictReader(io.StringIO(txt)):
            if row.get("FinInstrmTp", "").strip() != "STF":
                continue
            s = row.get("TckrSymb", "").strip()
            out.setdefault(s, {"oi": 0.0, "mwpl": None})
            out[s]["oi"] += num(row.get("OpnIntrst")) or 0
        return out or None
    except Exception as e:  # noqa: BLE001
        log(f"  ! fo udiff {ymd}: {e}")
        return None


def nse_sectors():
    txt = cached(f"nifty500_{dt.date.today():%Y%m}.csv",
                 f"{NSE_ARCH}/content/indices/ind_nifty500list.csv",
                 referer="https://www.nseindia.com/")
    out = {}
    if txt:
        for row in csv.DictReader(io.StringIO(txt)):
            sym = (row.get("Symbol") or "").strip()
            ind = (row.get("Industry") or "").strip()
            if sym and ind:
                out[sym] = ind
    log(f"NSE: sector map for {len(out)} stocks")
    return out


ETF_HINT = re.compile(r"(ETF|BEES|IETF|LIQUID|GOLD|SILVER|NIFTY|SENSEX|NIF100|MON100|MAFANG|HNGSNG)")


def nse_equity_list():
    """Listed companies (excludes ETFs / funds). Falls back to a name heuristic."""
    txt = cached(f"equity_l_{dt.date.today():%Y%m}.csv",
                 f"{NSE_ARCH}/content/equities/EQUITY_L.csv", referer="https://www.nseindia.com/")
    out = set()
    if txt:
        for row in csv.DictReader(io.StringIO(txt)):
            sym = (row.get("SYMBOL") or "").strip()
            if sym:
                out.add(sym)
    log(f"NSE: equity list {len(out)} companies")
    return out


def trading_days(n: int, max_back: int = 140):
    """Collect the last n sessions that have a bhavcopy (skips holidays)."""
    days, d = [], dt.datetime.now(IST).date()
    # before 7pm IST today's file is usually not out yet
    if dt.datetime.now(IST).hour < 19:
        d -= dt.timedelta(days=1)
    tries = 0
    while len(days) < n and tries < max_back:
        if d.weekday() < 5:
            b = nse_bhav(d)
            if b:
                days.append((d, b))
        d -= dt.timedelta(days=1)
        tries += 1
    days.reverse()
    return days


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


def oi_logic(pct, oichg):
    if pct is None or oichg is None:
        return None
    if pct >= 0 and oichg >= 0:
        return "Long Buildup"
    if pct < 0 and oichg >= 0:
        return "Short Buildup"
    if pct < 0 and oichg < 0:
        return "Long Unwinding"
    return "Short Covering"


def build_stocks(n_days: int, avg_window: int):
    days = trading_days(n_days)
    if not days:
        log("NSE: no bhavcopy available - keeping existing stock files")
        return None, None
    log(f"NSE: {len(days)} sessions {days[0][0]} .. {days[-1][0]}")
    ois = []
    for d, _ in days:
        ois.append(nse_oi(d))
    have_oi = sum(1 for o in ois if o)
    log(f"NSE: OI files for {have_oi}/{len(days)} sessions")
    sector = nse_sectors()

    fno = set()
    for o in ois[-5:]:
        if o:
            fno |= set(o.keys())

    dates = [d.isoformat() for d, _ in days]
    # ---------------- per-stock series for F&O names (the "Analysis" sheet)
    series = {}
    for sym in sorted(fno):
        rows = []
        prev_oi = None
        for (d, b), o in zip(days, ois):
            r = b.get(sym)
            oi = (o or {}).get(sym, {}).get("oi") if o else None
            if r is None:
                rows.append(None)
                prev_oi = oi if oi is not None else prev_oi
                continue
            pct = ((r["c"] - r["pc"]) / r["pc"] * 100) if r["c"] and r["pc"] else None
            action = (r["qty"] / r["trades"]) if r["qty"] and r["trades"] else None
            oichg = (oi - prev_oi) if (oi is not None and prev_oi is not None) else None
            rows.append([
                r["o"], r["h"], r["l"], r["c"], r["pc"], r["vwap"],
                round(pct, 2) if pct is not None else None,
                r["dp"], r["dq"], r["qty"], r["trades"],
                round(action, 1) if action is not None else None,
                oi, oichg, r["to"],
            ])
            prev_oi = oi if oi is not None else prev_oi
        if any(rows):
            series[sym] = {"sector": sector.get(sym), "rows": rows}
    stocks = {
        "dates": dates,
        "columns": ["open", "high", "low", "close", "prev_close", "vwap", "pct",
                    "deliv_pct", "deliv_qty", "qty", "trades", "action", "oi", "oi_chg",
                    "turnover_lacs"],
        "stocks": series,
    }

    # ---------------- latest-session scanner for all liquid EQ stocks
    d_last, b_last = days[-1]
    o_last = ois[-1] or {}
    o_prev = ois[-2] if len(ois) > 1 and ois[-2] else {}
    equities = nse_equity_list()
    scan = []
    win = days[-avg_window:]
    for sym, r in b_last.items():
        if r["series"] not in ("EQ", "BE") or not r["to"] or r["to"] < MIN_TURNOVER_LACS:
            continue
        if not r["c"] or not r["pc"] or not r["qty"] or not r["trades"]:
            continue
        if (equities and sym not in equities) or (not equities and ETF_HINT.search(sym)):
            continue  # skip ETFs / index funds
        hist = [b.get(sym) for _, b in win]
        dps = [h["dp"] for h in hist if h and h.get("dp") is not None]
        acts = [h["qty"] / h["trades"] for h in hist if h and h.get("qty") and h.get("trades")]
        highs = [h["h"] for _, b in days for h in [b.get(sym)] if h and h.get("h")]
        lows = [h["l"] for _, b in days for h in [b.get(sym)] if h and h.get("l")]
        hi, lo = (max(highs), min(lows)) if highs and lows else (None, None)
        rng = ((r["c"] - lo) / (hi - lo) * 100) if hi and lo and hi > lo else None
        # streak: consecutive recent sessions with delivery above window average
        avg_dp = mean(dps)
        streak = 0
        for h in reversed(hist):
            if h and h.get("dp") is not None and avg_dp and h["dp"] > avg_dp:
                streak += 1
            else:
                break
        oi_now = o_last.get(sym, {}).get("oi") if o_last else None
        oi_prev = o_prev.get(sym, {}).get("oi") if o_prev else None
        oichg = (oi_now - oi_prev) if oi_now is not None and oi_prev is not None else None
        pct = (r["c"] - r["pc"]) / r["pc"] * 100
        scan.append({
            "s": sym, "sec": sector.get(sym), "fno": sym in fno,
            "c": r["c"], "pct": round(pct, 2), "vwap": r["vwap"],
            "dp": r["dp"], "dpa": round(avg_dp, 2) if avg_dp else None,
            "act": round(r["qty"] / r["trades"], 1),
            "acta": round(mean(acts), 1) if acts else None,
            "to": round(r["to"] / 100, 2),        # Rs crore
            "dv": round((r["dq"] or 0) * (r["vwap"] or r["c"]) / 1e7, 2),  # delivery value Rs cr
            "rng": round(rng, 1) if rng is not None else None,
            "stk": streak,
            "oi": oi_now, "oic": oichg,
            "oip": round(oichg / oi_prev * 100, 2) if oichg is not None and oi_prev else None,
            "oil": oi_logic(pct, oichg),
        })
    scan.sort(key=lambda x: -x["to"])
    scan_out = {"date": d_last.isoformat(), "avg_window": min(avg_window, len(days)),
                "range_window": len(days), "min_turnover_cr": MIN_TURNOVER_LACS / 100,
                "rows": scan}
    log(f"NSE: scanner rows {len(scan)}, F&O series {len(series)}")
    return stocks, scan_out


def write(name: str, obj) -> None:
    DATA.mkdir(exist_ok=True)
    p = DATA / name
    p.write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    log(f"wrote {p.relative_to(ROOT)} ({p.stat().st_size/1024:.0f} KB)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=60, help="sessions of stock history")
    ap.add_argument("--avg", type=int, default=20, help="averaging window (sessions)")
    ap.add_argument("--skip-fpi", action="store_true")
    ap.add_argument("--skip-stocks", action="store_true")
    a = ap.parse_args()
    meta_p = DATA / "meta.json"
    meta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
    now = dt.datetime.now(IST).strftime("%Y-%m-%d %H:%M IST")

    if not a.skip_fpi:
        try:
            fpi = build_fpi()
            if fpi:
                write("fpi_sectors.json", fpi)
                meta["fpi_latest"] = fpi["dates"][-1]
                meta["fpi_updated"] = now
        except Exception as e:  # noqa: BLE001
            log(f"NSDL step failed: {e!r}")
    if not a.skip_stocks:
        try:
            stocks, scan = build_stocks(a.days, a.avg)
            if stocks:
                write("stocks.json", stocks)
                write("scan.json", scan)
                meta["stocks_latest"] = scan["date"]
                meta["stocks_updated"] = now
        except Exception as e:  # noqa: BLE001
            log(f"NSE step failed: {e!r}")
    meta["last_run"] = now
    meta["log"] = LOG[-40:]
    write("meta.json", meta)
    ok = (DATA / "fpi_sectors.json").exists() or (DATA / "scan.json").exists()
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()

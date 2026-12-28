# Contributing

Thanks for looking at the Darmstadt Public Transport Map. This is a small project, so the process is
light.

## Reporting a bug

Open an issue with:

- What you saw on the map and what you expected instead (line, stop or
  vehicle, and roughly when)
- Your browser and whether you were on phone or desktop
- A screenshot helps a lot for anything visual

Live data comes from the DELFI realtime feed and HEAG's own positions, so
"the bus was late" is usually the feed, not the map. "The bus was drawn in
the wrong place / with the wrong provenance" is exactly the kind of report
that helps.

## Sending a change

1. Fork the repo and create a branch.
2. Make your change. Keep it focused: one fix or feature per pull request.
3. Run the test suite the CI runs (see `.github/workflows/tests.yml`) before
   opening the PR.
4. If your change touches how vehicle positions are derived or drawn, say in
   the PR how you verified it against the live feed.

## Style

- Live, never scheduled: nothing on the map may be derived from a timetable.
  A GPS position and a prognosis-derived position must stay visually
  distinct, with provenance in the popup.
- EN/DE bilingual by default: user-facing strings need both languages.
- Phone-first layout, no horizontal scrolling.
- Comments explain *why*, especially around feed quirks.

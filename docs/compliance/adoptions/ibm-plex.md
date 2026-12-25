# Adoption record: IBM Plex (typefaces)

- **Component:** IBM Plex Sans and IBM Plex Mono, upright, as web fonts (woff2) — IBM Corp.
- **Use:** the typefaces of every page, served by the app itself from `app/fonts/`
  (`app/css/fonts.css`). Before this the pages loaded the same fonts from Google Fonts, so every
  visit told another company's server about it, and a page without internet access fell back to
  the machine's own font.
- **Tier:** open-source. **Status:** adopted.

## Licence (VTG-ADOPT-001 — verified, not assumed)

SIL Open Font License 1.1, no paid tier. It allows use, embedding and redistribution, also
inside a proprietary product. Its conditions:

- the copyright notice and the licence text travel with the files: `app/fonts/OFL.txt`;
- the fonts are not sold by themselves;
- a modified version does not use the reserved name "Plex": the files are unmodified copies of
  those Google Fonts serves.

## Verification

`app/tests/own_fonts.spec.js`: every font file loads, and no page asks another host for anything.

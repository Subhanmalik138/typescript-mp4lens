# Examples

Generate the synthetic faststart MP4 and inspect it:

```sh
npm run build
node dist/src/cli.js demo --out demo.mp4
node dist/src/cli.js info demo.mp4
node dist/src/cli.js tree demo.mp4
node dist/src/cli.js check demo.mp4 --strict   # exits 0
```

Point the same commands at any real `.mp4` / `.mov` file. A file whose
`mdat` precedes its `moov` will report `faststart: no` and a
`not-faststart` warning from `check`.

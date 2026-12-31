# Annotation game

A text game for the terminal, written in Haskell. It shows one event of a recording,
asks one question, and your answer brings the annotation a step closer to done:

1. Is this exactly one step? Say yes, cut it in two, or join it with the one before.
2. Does the text say what happens? Say yes, or type a better one.
3. For something typed: is it an error, the repair of one, or neither?
   For something shown: which program speaks?

Where nobody has made events yet, the game proposes them and you decide: a person types
until Enter, then programs speak until the next key.

You play recordings of your own, and shared ones that you may annotate. Each answer changes
the annotation at once, and the history of the recording shows it. Each question about an
annotation gives points once: 5 for agreeing, 15 for correcting, cutting or joining, 20 for
a new event. The score is in your profile in the web app; only you see it.

## Build and play

On Debian or Ubuntu:

```bash
sudo apt install ghc libghc-aeson-dev libghc-http-client-tls-dev libghc-hspec-dev libghc-quickcheck2-dev
runghc Setup.hs configure --enable-tests && runghc Setup.hs build && ./dist/build/rules/rules
./dist/build/annotation-game/annotation-game https://autodocs.claif.de
```

Elsewhere, `cabal run annotation-game -- https://autodocs.claif.de` does the same.
Your password goes only to the web app and is not stored; accounts that exist only through
single sign-on cannot sign in here. Without https the game connects only to this computer.

## Where things are

| Module | Purpose |
| --- | --- |
| `Rules` | Which event comes next, what is asked, proposals, places to cut. Pure |
| `Screen` | A small terminal that marks what an event wrote. Pure |
| `Cast` | Reads asciinema recordings. Pure |
| `Api` | Talks to the web app: `/api/game` |
| `Terminal`, `Play` | Keys, one line of text, and the game itself |

The web app counts the points and changes the annotations
(`autodocs-app/app/lib/server/recordings/game-service.ts`), and needs `db/init/016_annotation_game.sql`.

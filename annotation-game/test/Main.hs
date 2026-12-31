module Main (main) where

import Autodocs.Game.Cast
import Autodocs.Game.Rules
import Autodocs.Game.Screen (blank, feed, marked, paint, plainLine, startMarking)
import Autodocs.Game.Terminal (Press (..), begin, edit, safe)
import Autodocs.Game.Terminal qualified as Terminal
import Autodocs.Game.Types
import Data.Set qualified as Set
import Data.Text (Text)
import Data.Text qualified as Text
import Test.Hspec
import Test.QuickCheck

typed, shown :: Int -> Text -> Event
typed when = Event when Typed
shown when = Event when Shown

note :: Text -> Int -> Int -> Origin -> Maybe Int -> Annotation
note key a b who level = Annotation key "layer" (Range a b) key level Nothing Nothing who 1

table :: [Event] -> [Annotation] -> [(Text, Question)] -> Game
table recorded notes done = Game (Recording 80 24 recorded) (Session [Layer "layer" "AI" 0] notes) (Set.fromList [Answered key step | (key, step) <- done]) Set.empty 0

-- | A prompt, a mistake with its repair, an answer, and the next prompt.
work :: [Event]
work =
  [ shown 0 "$ ", typed 1000 "l", shown 1010 "l", typed 1200 "x", shown 1210 "x", typed 2000 "\DEL", shown 2010 "\b \b", typed 2500 "s\r", shown 2510 "s\r\n"
  , shown 2600 "notes.txt\r\n", shown 2700 "music\r\n", shown 2800 "$ ", typed 9000 "exit\r", shown 9100 "exit\r\n" ]

ask :: Game -> Maybe (Text, Question)
ask game = case nextTurn game of
  Just Ask { annotation = current, asked = step } -> Just (annotationId current, step)
  _ -> Nothing

screenOf :: [Text] -> [Text] -> [Text]
screenOf old new = map plainLine (marked (foldl feed (startMarking (foldl feed (blank 20 5) old)) new))

main :: IO ()
main = hspec $ do
  describe "questions" $ do
    let notes = [note "all" 0 9000 Ai Nothing, note "keys" 1000 2505 Ai (Just 0), note "files" 2510 2800 Ai (Just 0)]
    it "ask about each event in order, and never about a branch" $ do
      ask (table work notes []) `shouldBe` Just ("keys", IsOneEvent)
      ask (table work notes [("keys", IsOneEvent)]) `shouldBe` Just ("keys", IsTextRight)
      ask (table work notes [("keys", IsOneEvent), ("keys", IsTextRight)]) `shouldBe` Just ("keys", WhichMark)
      ask (table work notes [("keys", step) | step <- [minBound ..]]) `shouldBe` Just ("files", IsOneEvent)
      ask (table work notes [("files", IsOneEvent), ("files", IsTextRight), ("keys", IsOneEvent), ("keys", IsTextRight), ("keys", WhichMark)]) `shouldBe` Just ("files", WhichProgram)
    it "leave out what the player skipped" $
      ask (table work notes []) { skipped = Set.singleton "keys" } `shouldBe` Just ("files", IsOneEvent)
    it "play the newest timeline of a model" $ do
      let old = note "old" 0 10 Ai (Just 0)
          mine = (note "mine" 0 10 Human Nothing) { layerId = "hand" }
          new = (note "new" 0 10 Ai (Just 0)) { layerId = "second" }
          timelines = [Layer "hand" "Notes" 5, Layer "second" "AI, new" 3, Layer "layer" "AI" 1]
      map annotationId (eventsOf (Session timelines [old, mine, new])) `shouldBe` ["new"]
      map annotationId (eventsOf (Session timelines [mine])) `shouldBe` []
      map annotationId (eventsOf (Session [Layer "hand" "Notes" 0] [mine])) `shouldBe` ["mine"]
    it "see a person's annotation around others as a group" $
      map annotationId (eventsOf (Session [Layer "layer" "Notes" 0] [note "a" 0 10 Human Nothing, note "b" 0 4 Human Nothing, note "c" 5 10 Human Nothing, note "d" 11 12 Human Nothing])) `shouldBe` ["b", "c", "d"]

  describe "proposals" $ do
    let made ranges = propose work ranges 0
    it "follow the turns of person and program" $ do
      made [] `shouldBe` Just (Range 0 0)
      made [Range 0 0] `shouldBe` Just (Range 1000 2500)
      made [Range 0 0, Range 1000 2500] `shouldBe` Just (Range 2510 2800)
      made [Range 0 2800] `shouldBe` Just (Range 9000 9000)
      made [Range 0 2800, Range 9000 9100] `shouldBe` Nothing
    it "stop before an event that exists" $ made [Range 0 0, Range 2000 2010] `shouldBe` Just (Range 1000 1210)
    it "go on when the player says so" $ extend work [Range 0 0] (Range 1000 2500) `shouldBe` Range 1000 2800
    it "do not go on over an event that exists" $ extend work [Range 2510 2600] (Range 1000 2500) `shouldBe` Range 1000 2500
    it "cut a recording without keys at a long silence" $
      propose [shown 0 "a", shown 500 "b", shown 5000 "c"] [] 0 `shouldBe` Just (Range 0 500)
    it "never lie in an event, and always end" $ property $ \(steps' :: [(Positive Int, Bool)]) ->
      let recorded = [if isKey then typed when "\r" else shown when "x\n" | (when, isKey) <- zip (scanl1 (+) [gap | (Positive gap, _) <- steps']) (map snd steps')]
          run taken = case propose recorded taken 0 of { Nothing -> taken; Just new -> run (new : taken) }
          ranges = run []
      in all (\event -> length (filter (`inside` time event) ranges) == 1) recorded

  describe "cutting" $ do
    it "is possible at another kind of key" $
      [(at piece, preview piece) | piece <- piecesOf work (Range 1000 2505)] `shouldBe` [(1000, "lx"), (2000, "[Backspace]"), (2500, "s[Enter]")]
    it "is possible where a program speaks, and at its rows" $
      map at (piecesOf work (Range 2500 2800)) `shouldBe` [2500, 2510, 2600, 2700, 2800]
    it "offers a limited number of places" $
      length (piecesOf [shown when "row\n" | when <- [1 .. 1000]] (Range 0 2000)) `shouldSatisfy` (<= mostPieces)

  it "keys have names" $ do
    keysText "ls\t\r" `shouldBe` "ls[Tab][Enter]"
    keysText "\ESC[A\ESC[A\ESCOB\ETX" `shouldBe` "[Up x2][Down][Ctrl+C]"
    keysText "\ESC[200~hi\ESC[201~" `shouldBe` "hi"

  describe "the screen" $ do
    it "shows what is new, with what was before it" $
      screenOf ["one\r\ntwo\r\n$ "] ["ls\r\nnotes\r\n"] `shouldBe` ["one", "two", "$ ls", "notes"]
    it "shows where the work stands when nothing is new" $ screenOf ["one\r\ntwo"] [] `shouldBe` ["one", "two"]
    it "keeps new rows that scrolled away" $ screenOf ["old\r\n"] [Text.concat [Text.pack (show n) <> "\r\n" | n <- [1 .. 9 :: Int]]] `shouldBe` map (Text.pack . show) [1 .. 9 :: Int]
    it "follows cursor movements and deleting" $ screenOf [] ["abc\b\b\ESC[K\r\nx\ESC[1;1HZ"] `shouldBe` ["Z", "x"]
    it "waits for the rest of a control sequence" $ screenOf [] ["a\ESC[3", "1mb\ESC]0;title", " more\BELc"] `shouldBe` ["abc"]
    it "returns from the second page of a program" $ screenOf ["shell"] ["\ESC[?1049h\ESC[Hmanual\ESC[?1049l!"] `shouldBe` ["shell!"]
    it "scrolls inside a region" $ screenOf [] ["1\r\n2\r\n3\ESC[1;2r\ESC[2;1H\nnew"] `shouldBe` ["1", "2", "new", "3"]
    it "never lets a control sign out" $ property $ \(pieces :: [String]) ->
      let rows' = marked (foldl feed (blank 30 6) (map Text.pack pieces))
      in all (Text.all (>= ' ') . plainLine) rows' && not (any (Text.isInfixOf "\ESC]" . paint 30) rows')

  describe "typing" $ do
    let result = foldl (flip edit) (begin "cd")
    it "edits a line" $ result [GoLeft, Terminal.Letter 'x', GoEnd, Terminal.Letter '!', Backspace] `shouldBe` result [GoLeft, Terminal.Letter 'x', GoRight]
    it "makes foreign text harmless" $ safe "a\ESC]52;c;x\BELb\x202E" `shouldBe` "a ]52;c;x b "

  describe "recordings" $ do
    it "of version 2 have absolute times, of version 3 relative ones" $ do
      (events <$> parseCast "{\"version\":2,\"width\":90,\"height\":30}\n[1.5,\"o\",\"a\"]\n[2,\"i\",\"b\"]\nbroken") `shouldBe` Right [shown 1500 "a", typed 2000 "b"]
      parseCast "{\"version\":3,\"term\":{\"cols\":90,\"rows\":30}}\n# note\n[1.5,\"o\",\"a\"]\n[2,\"x\",\"0\"]\n" `shouldBe` Right (Recording 90 30 [shown 1500 "a", Event 3500 Other "0"])
      parseCast "{\"version\":1,\"width\":80,\"height\":24,\"stdout\":[[1,\"a\"],[1,\"b\"]]}" `shouldBe` Right (Recording 80 24 [shown 1000 "a", shown 2000 "b"])
    it "that are none say so" $ parseCast "hello" `shouldBe` Left "This is not an asciinema recording."

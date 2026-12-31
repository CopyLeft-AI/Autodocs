-- | The rules of the game: which event comes next, and what is asked about it.
--
-- Each event has up to three steps, asked in this order because each one builds on the
-- one before: is it one event, does its text say what happens, and a detail (an error or
-- its repair for what a person typed, the program for what a program showed).
--
-- Where nobody made events, the game proposes them, from facts of the recording only: a
-- person types until Enter, then programs speak until the next key. The player decides.
module Autodocs.Game.Rules
  ( Turn (..), Game (..), nextTurn, playedLayer, eventsOf, stepsOf, isDone
  , propose, extend
  , Actor (..), actorOf
  , Piece (..), piecesOf, mostPieces
  , typedIn, keysText
  ) where

import Autodocs.Game.Types
import Data.Char (chr, isAlpha, ord)
import Data.IntSet qualified as Times
import Data.List (find, foldl', group, sortBy, sortOn)
import Data.Maybe (listToMaybe)
import Data.Ord (comparing)
import Data.Set (Set)
import Data.Set qualified as Set
import Data.Text (Text)
import Data.Text qualified as Text

data Game = Game
  { recording :: Recording
  , session :: Session
  , answered :: Set Answered
  , skipped :: Set Text
  -- ^ Events that the player does not want to see now.
  , skippedUntil :: Int
  -- ^ No events are proposed before this time.
  }

data Turn
  = Ask { asked :: Question, annotation :: Annotation, previous :: Maybe Annotation, steps :: [Question], number :: Int, total :: Int }
  | Propose { proposal :: Range, onLayer :: Maybe Text }
  deriving (Eq, Show)

-- | The next question; Nothing when everything here is answered or skipped.
nextTurn :: Game -> Maybe Turn
nextTurn game = case open ++ proposals of
  turn : _ -> Just turn
  [] -> Nothing
  where
    layer = playedLayer (session game)
    made = eventsOf (session game)
    keys = keyTimes (events (recording game))
    open =
      [ Ask { asked = first, annotation = current, previous = before, steps = wanted, number = place, total = length made }
      | (place, before, current) <- zip3 [1 ..] (Nothing : map Just made) made
      , annotationId current `Set.notMember` skipped game
      , let wanted = stepsOf keys current
      , first : _ <- [filter (not . isDone game current) wanted]
      ]
    proposals = [Propose found (layerKey <$> layer) | Just found <- [propose (events (recording game)) (map range made) (skippedUntil game)]]

isDone :: Game -> Annotation -> Question -> Bool
isDone game current step = Answered (annotationId current) step `Set.member` answered game

-- | The timeline that is played: the newest one of a model, otherwise the first one.
playedLayer :: Session -> Maybe Layer
playedLayer (Session timelines notes) = listToMaybe (filter ofModel (reverse sorted) ++ sorted)
  where
    sorted = sortOn position timelines
    ofModel layer = any (\note -> layerId note == layerKey layer && origin note == Ai) notes

-- | The annotations of the played timeline that hold no others, in order of time.
eventsOf :: Session -> [Annotation]
eventsOf current = [note | (note, next) <- zip sorted (map Just (drop 1 sorted) ++ [Nothing]), not (isBranch note), not (maybe False (note `holds`) next)]
  where
    sorted = sortBy inTree [note | note <- annotations current, Just (layerId note) == (layerKey <$> playedLayer current)]
    -- What holds others comes before what lies inside, so an event that holds another one holds the next one.
    inTree = comparing (from . range) <> comparing (not . canHold) <> comparing (\note -> (if canHold note then negate else id) (to (range note)))

-- | A model's annotation for several others; its events always have a depth.
isBranch :: Annotation -> Bool
isBranch note = origin note == Ai && depth note == Nothing

canHold :: Annotation -> Bool
canHold note = origin note /= Ai || isBranch note

holds :: Annotation -> Annotation -> Bool
holds outer inner = canHold outer && a <= c && d <= b && (b - a > d - c || (isBranch outer && not (canHold inner)))
  where
    Range a b = range outer
    Range c d = range inner

data Actor = Person | Program | Unknown deriving (Eq, Show)

keyTimes :: [Event] -> Times.IntSet
keyTimes recorded = Times.fromList [time event | event <- recorded, kind event == Typed]

actorOf :: Times.IntSet -> Range -> Actor
actorOf keys (Range a b)
  | Times.null keys = Unknown
  | maybe False (<= b) (Times.lookupGE a keys) = Person
  | otherwise = Program

stepsOf :: Times.IntSet -> Annotation -> [Question]
stepsOf keys note = [IsOneEvent, IsTextRight] ++ case actorOf keys (range note) of
  Person -> [WhichMark]
  Program -> [WhichProgram]
  Unknown -> []

-- | Enter, Ctrl+C and Ctrl+D hand the word to the program.
isAnswer :: Event -> Bool
isAnswer event = kind event == Typed && Text.any (`elem` ("\r\n\ETX\EOT" :: String)) (content event)

-- | The next stretch that looks like one event and lies in none; Nothing when there is none.
propose :: [Event] -> [Range] -> Int -> Maybe Range
propose recorded taken start = case dropWhile unwanted spoken of
  [] -> Nothing
  first : rest ->
    let limit = minimum (maxBound : [a | Range a _ <- taken, a > time first])
    in Just (stretch hasKeys first (takeWhile ((< limit) . time) rest))
  where
    spoken = filter ((/= Other) . kind) recorded
    hasKeys = any ((== Typed) . kind) spoken
    unwanted event = time event < start || any (`inside` time event) taken

stretch :: Bool -> Event -> [Event] -> Range
stretch hasKeys first rest = Range (time first) (time (last (first : belonging)))
  where
    belonging
      | not hasKeys = untilSilence
      | kind first == Shown = takeWhile ((/= Typed) . kind) rest
      | isAnswer first = []
      | (typing, enter : _) <- break isAnswer rest = typing ++ [enter]
      | otherwise = untilSilence
    untilSilence = map snd (takeWhile (\(before, event) -> time event - time before < longSilence) (zip (first : rest) rest))

longSilence :: Int
longSilence = 2000

-- | The proposal together with the stretch after it: "it goes on".
extend :: [Event] -> [Range] -> Range -> Range
extend recorded taken current = case propose recorded taken (to current + 1) of
  Just next | not (any (\(Range a _) -> a > to current && a < from next) taken) -> current { to = to next }
  _ -> current

-- | A place where an event can be cut.
data Piece = Piece { at :: Int, by :: Actor, preview :: Text } deriving (Eq, Show)

mostPieces :: Int
mostPieces = 30

data Group = Letters | Special Text | Output deriving (Eq, Show)

-- | An event can be cut at another kind of key, where a program begins to speak, and at the
-- rows of its output. The first piece is the beginning of the event itself.
piecesOf :: [Event] -> Range -> [Piece]
piecesOf recorded wanted = map toPiece (thin (apart (reverse pieces)))
  where
    here = [event | event <- recorded, kind event /= Other, wanted `inside` time event]
    (pieces, _) = foldl' add ([], not (any ((== Typed) . kind) here)) here

    add (found, answering) event
      | kind event == Typed =
          let sort' = groupOf (content event)
              answered' = isAnswer event || sort' /= Letters
          in case found of
               (begun, was, text) : others | was /= Output, was == sort' || onlyEnter (content event) -> ((begun, was, text <> content event) : others, answered')
               _ -> ((time event, sort', content event) : found, answered')
      -- What comes back while typing letters is only their echo.
      | not answering && not (Text.any (== '\n') shown) = (found, answering)
      | otherwise = case found of
          (begun, Output, text) : others | not (rowEnds text) || Text.null (Text.strip shown) -> ((begun, Output, text <> shown) : others, answering)
          _ | Text.null (Text.strip shown) -> (found, answering)
          _ -> ((time event, Output, shown) : found, answering)
      where shown = withoutControls (content event)

    onlyEnter = all (== Named "Enter") . toKeys . Text.unpack
    rowEnds text = "\n" `Text.isSuffixOf` text
    groupOf text = case toKeys (Text.unpack text) of
      [Named name] | name /= "Enter" -> Special name
      _ -> Letters
    -- Two pieces in the same millisecond cannot be separated.
    apart found = [piece | (piece@(begun, _, _), before) <- zip found (-1 : map (\(a, _, _) -> a) found), begun > before]
    thin found = [piece | (index, piece) <- zip [0 :: Int ..] found, index `mod` max 1 ((length found + mostPieces - 1) `div` mostPieces) == 0]
    toPiece (begun, Output, text) = Piece begun Program (maybe "" Text.strip (find (not . Text.null . Text.strip) (Text.lines text)))
    toPiece (begun, _, text) = Piece begun Person (keysText text)

data Key = Letter Char | Named Text deriving (Eq, Show)

-- | Keys as a person would name them; the same key several times is written once: @[Down x3]@.
keysText :: Text -> Text
keysText = Text.concat . map write . group . toKeys . Text.unpack
  where
    write run@(Letter _ : _) = Text.pack [letter | Letter letter <- run]
    write run@(Named name : _) = "[" <> name <> (if length run > 1 then " x" <> Text.pack (show (length run)) else "") <> "]"
    write [] = ""

typedIn :: [Event] -> Range -> Text
typedIn recorded wanted = keysText (Text.concat [content event | event <- recorded, kind event == Typed, wanted `inside` time event])

toKeys :: String -> [Key]
toKeys = \case
  [] -> []
  '\ESC' : '[' : rest | (numbers, final : after) <- break (\c -> c >= '@' && c <= '~') rest -> sequenceKey numbers final ++ toKeys after
  '\ESC' : 'O' : final : after -> sequenceKey "" final ++ toKeys after
  '\ESC' : letter : after | isAlpha letter -> Named (Text.pack ['A', 'l', 't', '+', letter]) : toKeys after
  '\ESC' : after -> Named "Esc" : toKeys after
  '\r' : '\n' : after -> Named "Enter" : toKeys after
  key : after
    | key `elem` ("\r\n" :: String) -> Named "Enter" : toKeys after
    | key == '\t' -> Named "Tab" : toKeys after
    | key `elem` ("\DEL\b" :: String) -> Named "Backspace" : toKeys after
    | key < ' ' -> Named (Text.pack ("Ctrl+" <> [chr (ord key + 64)])) : toKeys after
    | otherwise -> Letter key : toKeys after

sequenceKey :: String -> Char -> [Key]
sequenceKey numbers final = case (numbers, final) of
  -- The terminal's own signs around pasted text.
  ("200", '~') -> []
  ("201", '~') -> []
  (_, '~') | Just name <- lookup numbers [("1", "Home"), ("3", "Delete"), ("4", "End"), ("5", "PageUp"), ("6", "PageDown"), ("7", "Home"), ("8", "End")] -> [Named name]
  (_, _) | Just name <- lookup final [('A', "Up"), ('B', "Down"), ('C', "Right"), ('D', "Left"), ('H', "Home"), ('F', "End")] -> [Named name]
  _ -> [Named "special key"]

-- | The words of an output, without colours and cursor movements.
withoutControls :: Text -> Text
withoutControls = Text.pack . clean . Text.unpack
  where
    clean = \case
      [] -> []
      '\ESC' : '[' : rest -> clean (drop 1 (dropWhile (\c -> c < '@' || c > '~') rest))
      '\ESC' : ']' : rest -> clean (afterTitle rest)
      '\ESC' : c : rest | c `elem` ("()#" :: String) -> clean (drop 1 rest)
      '\ESC' : rest -> clean (drop 1 rest)
      c : rest
        | c < ' ' && c /= '\n' || c == '\DEL' -> clean rest
        | otherwise -> c : clean rest
    afterTitle = \case
      [] -> []
      '\BEL' : rest -> rest
      '\ESC' : '\\' : rest -> rest
      _ : rest -> afterTitle rest

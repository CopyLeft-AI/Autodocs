-- | A small terminal: plays the output of a recording onto a screen, and remembers which
-- characters are new since a moment. Only text and colours ever leave it, so nothing in a
-- recording can control the terminal of the player.
module Autodocs.Game.Screen
  ( Screen, blank, feed, startMarking
  , Line, Piece (..), marked, isFresh, plainLine
  , paint
  ) where

import Data.Char (GeneralCategory (..), generalCategory)
import Data.IntMap.Strict (IntMap)
import Data.IntMap.Strict qualified as Map
import Data.List (dropWhileEnd, groupBy)
import Data.Function (on)
import Data.Maybe (fromMaybe, mapMaybe)
import Data.Text (Text)
import Data.Text qualified as Text
import Text.Read (readMaybe)

data Style = Style { ink :: [Int], paper :: [Int], isBold :: Bool, isTurned :: Bool } deriving (Eq, Show)

data Cell = Cell { letter :: Char, style :: Style, isNew :: Bool } deriving (Eq, Show)

type Row = IntMap Cell

data Page = Page { grid :: IntMap Row, line :: Int, column :: Int } deriving (Eq, Show)

data Screen = Screen
  { width :: Int
  , height :: Int
  , page :: Page
  , beneath :: Maybe Page
  -- ^ The normal page, while a program such as less uses the second one.
  , saved :: (Int, Int)
  , region :: (Int, Int)
  , pen :: Style
  , unfinished :: String
  -- ^ The beginning of a control sequence whose rest is in the next output.
  , gone :: [Row]
  -- ^ Rows with new characters that left the screen at the top, the last one first.
  }

blank :: Int -> Int -> Screen
blank wide high = Screen wide high (Page Map.empty 0 0) Nothing (0, 0) (0, high - 1) plain "" []

plain :: Style
plain = Style [] [] False False

-- | From here on, what is written counts as new.
startMarking :: Screen -> Screen
startMarking screen = screen { page = old (page screen), beneath = old <$> beneath screen, gone = [] }
  where old current = current { grid = Map.map (Map.map (\cell -> cell { isNew = False })) (grid current) }

feed :: Screen -> Text -> Screen
feed screen text = go screen { unfinished = "" } (unfinished screen <> Text.unpack text)
  where
    go current = \case
      [] -> current
      '\ESC' : rest -> case control rest of
        Nothing -> current { unfinished = take 4096 ('\ESC' : rest) }
        Just (action, after) -> let next = action current in next `seq` go next after
      c : rest -> let next = plainKey c current in next `seq` go next rest

plainKey :: Char -> Screen -> Screen
plainKey c screen = case c of
  '\n' -> down screen
  '\r' -> move (\p -> p { column = 0 }) screen
  '\b' -> move (\p -> p { column = max 0 (min (width screen - 1) (column p) - 1) }) screen
  '\t' -> move (\p -> p { column = min (width screen - 1) ((column p `div` 8 + 1) * 8) }) screen
  _ | c < ' ' || c == '\DEL' || isInvisible c -> screen
    | otherwise -> write c screen

isInvisible :: Char -> Bool
isInvisible c = generalCategory c `elem` [Control, Format, Surrogate, NonSpacingMark, EnclosingMark, LineSeparator, ParagraphSeparator]

write :: Char -> Screen -> Screen
write c screen
  | column (page screen) + wide > width screen = write c (down (move (\p -> p { column = 0 }) screen))
  | otherwise = move put screen
  where
    wide = if isWide c then 2 else 1
    put p = p { grid = Map.insert (line p) (insertCells (column p) (rowAt p)) (grid p), column = column p + wide }
    insertCells place row = (if wide == 2 then Map.delete (place + 1) else id) (Map.insert place (Cell c (pen screen) True) row)

isWide :: Char -> Bool
isWide c = c >= '\x1100' && any (\(a, b) -> a <= c && c <= b)
  [('\x1100', '\x115F'), ('\x2E80', '\xA4CF'), ('\xAC00', '\xD7A3'), ('\xF900', '\xFAFF'), ('\xFE30', '\xFE6F'), ('\xFF00', '\xFF60'), ('\x1F300', '\x1FAFF'), ('\x20000', '\x3FFFD')]

rowAt :: Page -> Row
rowAt p = Map.findWithDefault Map.empty (line p) (grid p)

move :: (Page -> Page) -> Screen -> Screen
move change screen = screen { page = change (page screen) }

down :: Screen -> Screen
down screen
  | line (page screen) == snd (region screen) = scroll 1 screen
  | otherwise = move (\p -> p { line = min (height screen - 1) (line p + 1) }) screen

up :: Screen -> Screen
up screen
  | line (page screen) == fst (region screen) = scroll (-1) screen
  | otherwise = move (\p -> p { line = max 0 (line p - 1) }) screen

-- | Move the rows of the region up, or down for a negative number.
scroll :: Int -> Screen -> Screen
scroll count screen = shift (region screen) count kept
  where
    leaving = [row | place <- [0 .. count - 1], Just row <- [Map.lookup place (grid (page screen))], any isNew row]
    kept | fst (region screen) == 0 && beneath screen == Nothing = screen { gone = reverse leaving <> gone screen }
         | otherwise = screen

shift :: (Int, Int) -> Int -> Screen -> Screen
shift (top, bottom) count = move $ \p ->
  let (within, outside) = Map.partitionWithKey (\place _ -> place >= top && place <= bottom) (grid p)
      moved = Map.filterWithKey (\place _ -> place >= top && place <= bottom) (Map.mapKeysMonotonic (subtract count) within)
  in p { grid = Map.union moved outside }

-- | One control sequence without its first sign, and what follows; Nothing when it is not complete.
control :: String -> Maybe (Screen -> Screen, String)
control = \case
  [] -> Nothing
  '[' : rest -> case span (\c -> c < '@' || c > '~') rest of
    (_, []) -> Nothing
    (numbers, final : after) -> Just (sequenceOf numbers final, after)
  c : rest | c `elem` ("]P_^X" :: String) -> (id,) <$> skipText rest
  c : rest | c `elem` ("()*+#% " :: String) -> if null rest then Nothing else Just (id, drop 1 rest)
  '7' : rest -> Just (save, rest)
  '8' : rest -> Just (restore, rest)
  'M' : rest -> Just (up, rest)
  'D' : rest -> Just (down, rest)
  'E' : rest -> Just (down . move (\p -> p { column = 0 }), rest)
  'c' : rest -> Just (\screen -> (blank (width screen) (height screen)) { gone = gone screen }, rest)
  _ : rest -> Just (id, rest)
  where
    skipText = \case
      [] -> Nothing
      '\BEL' : rest -> Just rest
      ['\ESC'] -> Nothing
      '\ESC' : '\\' : rest -> Just rest
      _ : rest -> skipText rest

save, restore :: Screen -> Screen
save screen = screen { saved = (line (page screen), column (page screen)) }
restore screen = move (\p -> p { line = fst (saved screen), column = snd (saved screen) }) screen

sequenceOf :: String -> Char -> Screen -> Screen
sequenceOf text final screen
  | take 1 text == "?" = if final `elem` ("hl" :: String) && any (`elem` [47, 1047, 1049]) (numbersOf (drop 1 text)) then secondPage (final == 'h') screen else screen
  | any (`elem` ("<=>!$ '\"" :: String)) text = screen
  | otherwise = case final of
      'A' -> move (\p -> p { line = max 0 (line p - many) }) screen
      'B' -> move (\p -> p { line = min lowest (line p + many) }) screen
      'C' -> move (\p -> p { column = min rightmost (column p + many) }) screen
      'D' -> move (\p -> p { column = max 0 (min rightmost (column p) - many) }) screen
      'E' -> move (\p -> p { line = min lowest (line p + many), column = 0 }) screen
      'F' -> move (\p -> p { line = max 0 (line p - many), column = 0 }) screen
      'G' -> move (\p -> p { column = toColumn many }) screen
      '`' -> move (\p -> p { column = toColumn many }) screen
      'd' -> move (\p -> p { line = toLine many }) screen
      'H' -> move (\p -> p { line = toLine many, column = toColumn (atLeastOne 1) }) screen
      'f' -> move (\p -> p { line = toLine many, column = toColumn (atLeastOne 1) }) screen
      'J' -> move clearPage screen
      'K' -> move (inRow clearRow) screen
      'L' -> shift (line (page screen), snd (region screen)) (negate many) screen
      'M' -> shift (line (page screen), snd (region screen)) many screen
      'P' -> move (inRow (\place row -> let (left, _, right) = splitAt' place row in left <> pull place many right)) screen
      '@' -> move (inRow (\place row -> let (left, here, right) = splitAt' place row in left <> Map.filterWithKey (\k _ -> k < width screen) (Map.mapKeysMonotonic (+ many) (maybe id (Map.insert place) here right)))) screen
      'X' -> move (inRow (\place -> Map.filterWithKey (\k _ -> k < place || k >= place + many))) screen
      'S' -> scroll many screen
      'T' -> scroll (negate many) screen
      'r' -> let top = toLine many; bottom = case drop 1 given of { n : _ | n > 0 -> toLine n; _ -> lowest }
             in (move (\p -> p { line = 0, column = 0 }) screen) { region = if top < bottom then (top, bottom) else (0, lowest) }
      's' -> save screen
      'u' -> restore screen
      'm' -> screen { pen = colour given (pen screen) }
      _ -> screen
  where
    given = numbersOf text
    first = fromMaybe 0 (lookup (0 :: Int) (zip [0 ..] given))
    many = atLeastOne 0
    atLeastOne place = max 1 (fromMaybe 1 (lookup (place :: Int) (zip [0 ..] given)))
    lowest = height screen - 1
    rightmost = width screen - 1
    toLine n = min lowest (max 1 n - 1)
    toColumn n = min rightmost (max 1 n - 1)
    inRow change p = p { grid = Map.insert (line p) (change (column p) (rowAt p)) (grid p) }
    splitAt' place row = Map.splitLookup place row
    pull place count right = Map.mapKeysMonotonic (subtract count) (Map.filterWithKey (\k _ -> k >= place + count) right)
    clearRow place = case first of
      0 -> Map.filterWithKey (\k _ -> k < place)
      1 -> Map.filterWithKey (\k _ -> k > place)
      _ -> const Map.empty
    clearPage p = case first of
      0 -> let q = inRow clearRow p in q { grid = Map.filterWithKey (\k _ -> k <= line p) (grid q) }
      1 -> let q = inRow clearRow p in q { grid = Map.filterWithKey (\k _ -> k >= line p) (grid q) }
      _ -> p { grid = Map.empty }

secondPage :: Bool -> Screen -> Screen
secondPage isOn screen = case (isOn, beneath screen) of
  (True, Nothing) -> screen { page = Page Map.empty 0 0, beneath = Just (page screen) }
  (False, Just normal) -> screen { page = normal, beneath = Nothing, region = (0, height screen - 1) }
  _ -> screen

numbersOf :: String -> [Int]
numbersOf text = map (fromMaybe 0 . readMaybe . take 6) (splitOn (map (\c -> if c == ':' then ';' else c) text))
  where
    splitOn rest = case break (== ';') rest of
      (one, []) -> [one]
      (one, _ : more) -> one : splitOn more

colour :: [Int] -> Style -> Style
colour codes current = case codes of
  [] -> current
  0 : rest -> colour rest plain
  1 : rest -> colour rest current { isBold = True }
  22 : rest -> colour rest current { isBold = False }
  7 : rest -> colour rest current { isTurned = True }
  27 : rest -> colour rest current { isTurned = False }
  38 : rest | (chosen, after) <- extended rest -> colour after current { ink = 38 : chosen }
  48 : rest | (chosen, after) <- extended rest -> colour after current { paper = 48 : chosen }
  39 : rest -> colour rest current { ink = [] }
  49 : rest -> colour rest current { paper = [] }
  n : rest
    | n >= 30 && n <= 37 || n >= 90 && n <= 97 -> colour rest current { ink = [n] }
    | n >= 40 && n <= 47 || n >= 100 && n <= 107 -> colour rest current { paper = [n] }
    | otherwise -> colour rest current
  where
    extended = \case
      5 : n : rest -> ([5, n], rest)
      2 : r : g : b : rest -> ([2, r, g, b], rest)
      rest -> ([5, 7], drop 2 rest)

-- | A stretch of one row in one style. What was there before the event has no style.
data Piece = Piece { styleOf :: Maybe Style, letters :: Text } deriving (Eq, Show)

type Line = [Piece]

-- | The rows around everything new, without the empty ones around them, and with the two rows before for orientation.
-- When nothing is new, the last rows of the screen.
marked :: Screen -> [Line]
marked screen = map toLine' (dropWhileEnd Map.null (dropWhile Map.null seen))
  where
    p = page screen
    rows = [Map.findWithDefault Map.empty place (grid p) | place <- [0 .. height screen - 1]]
    every = reverse (gone screen) <> rows
    isTouched row = any (\cell -> isNew cell && letter cell /= ' ') row
    fresh = [place | (place, row) <- zip [0 :: Int ..] every, isTouched row]
    filled = dropWhileEnd Map.null every
    seen = case fresh of
      [] -> drop (length filled - 4) filled
      _ -> take (maximum fresh - start + 1) (drop start every) where start = max 0 (minimum fresh - 2)

toLine' :: Row -> Line
toLine' row = [Piece (snd (head' run)) (Text.pack (map fst run)) | run <- groupBy ((==) `on` snd) cells]
  where
    cells = trim (fill 0 (Map.toAscList row))
    fill _ [] = []
    fill place ((k, cell) : rest) = replicate (k - place) (' ', Nothing) <> ((letter cell, if isNew cell then Just (style cell) else Nothing) : fill (k + if isWide (letter cell) then 2 else 1) rest)
    trim = dropWhileEnd (\(c, how) -> c == ' ' && maybe True (\s -> null (paper s) && not (isTurned s)) how)
    head' = \case { one : _ -> one; [] -> (' ', Nothing) }

-- | Whether the event wrote something in this row.
isFresh :: Line -> Bool
isFresh = any (maybe False (const True) . styleOf)

plainLine :: Line -> Text
plainLine = Text.concat . map letters

-- | One row for a real terminal, at most this wide: what is new in its colours, the rest in grey.
paint :: Int -> Line -> Text
paint space = Text.concat . mapMaybe one . shorten space
  where
    one (Piece how text)
      | Text.null text = Nothing
      | otherwise = Just ("\ESC[" <> Text.intercalate ";" (map (Text.pack . show) (codes how)) <> "m" <> text <> "\ESC[0m")
    codes = \case
      Nothing -> [0, 90]
      Just s -> [0] <> ink s <> paper s <> [1 | isBold s] <> [7 | isTurned s]
    shorten left = \case
      Piece how text : rest | left > 0 -> Piece how (Text.take left text) : shorten (left - Text.length text) rest
      _ -> []

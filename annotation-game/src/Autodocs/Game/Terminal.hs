-- | The player's own terminal: single keys, one line of text, and its size.
module Autodocs.Game.Terminal
  ( withTerminal, Press (..), press, chooseKey
  , Edit (..), begin, edit, typeLine, askSecret
  , terminalSize, say, clear, safe, wrap
  , grey, bright, green, red, yellow
  ) where

import Control.Exception (bracket)
import Data.Char (GeneralCategory (..), generalCategory, isAlpha)
import Data.Text (Text)
import Data.Text qualified as Text
import Data.Text.IO qualified as Text
import System.IO
import System.Process (CreateProcess (..), StdStream (..), proc, waitForProcess, withCreateProcess)

-- | Keys arrive one by one and are not shown; afterwards the terminal is as before.
withTerminal :: IO a -> IO a
withTerminal game = bracket prepare restore (const game)
  where
    prepare = do
      mapM_ (`hSetEncoding` utf8) [stdin, stdout, stderr]
      before <- (,) <$> hGetBuffering stdin <*> hGetEcho stdin
      hSetBuffering stdin NoBuffering
      hSetEcho stdin False
      hSetBuffering stdout (BlockBuffering Nothing)
      pure before
    restore (buffering, echo) = hSetBuffering stdin buffering >> hSetEcho stdin echo >> hFlush stdout

data Press = Letter Char | Enter | Backspace | GoLeft | GoRight | GoStart | GoEnd | EraseAll | Cancel | Ignored deriving (Eq, Show)

press :: IO Press
press = hFlush stdout >> getChar >>= \case
  '\n' -> pure Enter
  '\r' -> pure Enter
  '\DEL' -> pure Backspace
  '\b' -> pure Backspace
  '\SOH' -> pure GoStart
  '\ENQ' -> pure GoEnd
  '\NAK' -> pure EraseAll
  '\EOT' -> pure Cancel
  -- Escape alone, or the beginning of an arrow key.
  '\ESC' -> hWaitForInput stdin 50 >>= \case
    False -> pure Cancel
    True -> getChar >>= \c -> if c `elem` ("[O" :: String) then arrow <$> untilLetter "" else pure Ignored
  c | c < ' ' -> pure Ignored
    | otherwise -> pure (Letter c)
  where
    untilLetter before = getChar >>= \c -> if isAlpha c || c == '~' then pure (before, c) else untilLetter (before <> [c])
    arrow = \case
      (_, 'D') -> GoLeft
      (_, 'C') -> GoRight
      (_, 'H') -> GoStart
      (_, 'F') -> GoEnd
      _ -> Ignored

-- | Wait for one of these keys, large or small.
chooseKey :: [Char] -> IO Char
chooseKey wanted = press >>= \case
  Letter c | Just key <- lookup c ([(k, k) | k <- wanted] <> [(large, k) | (large, k) <- zip ['A' .. 'Z'] ['a' .. 'z'], k `elem` wanted]) -> pure key
  Enter | '\n' `elem` wanted -> pure '\n'
  _ -> chooseKey wanted

-- | A line of text and the place in it: what is before (backwards), and what is after.
data Edit = Edit { before' :: String, after' :: String } deriving (Eq, Show)

begin :: Text -> Edit
begin text = Edit (reverse (Text.unpack text)) ""

edit :: Press -> Edit -> Edit
edit key (Edit left right) = case (key, left, right) of
  (Letter c, _, _) -> Edit (c : left) right
  (Backspace, _ : rest, _) -> Edit rest right
  (GoLeft, c : rest, _) -> Edit rest (c : right)
  (GoRight, _, c : rest) -> Edit (c : left) rest
  (GoStart, _, _) -> Edit "" (reverse left <> right)
  (GoEnd, _, _) -> Edit (reverse right <> left) ""
  (EraseAll, _, _) -> Edit "" ""
  _ -> Edit left right

-- | Let the player write one line, beginning with this text; Nothing after Esc.
typeLine :: Text -> Text -> IO (Maybe Text)
typeLine prompt start = fst <$> terminalSize >>= \wide -> loop (max 10 (wide - Text.length prompt - 1)) (begin start)
  where
    loop space line = do
      let left = reverse (take (space - 1) (before' line))
          right = take (space - length left) (after' line)
      say ("\r\ESC[K" <> bright prompt <> safe (Text.pack left) <> "\ESC7" <> safe (Text.pack right) <> "\ESC8")
      press >>= \case
        Enter -> say "\n" >> pure (Just (Text.strip (Text.pack (reverse (before' line) <> after' line))))
        Cancel -> say "\n" >> pure Nothing
        key -> loop space (edit key line)

-- | For the password: nothing is shown.
askSecret :: Text -> IO Text
askSecret prompt = say (bright prompt) >> loop ""
  where
    loop typed = press >>= \case
      Enter -> say "\n" >> pure (Text.pack (reverse typed))
      Letter c -> loop (c : typed)
      Backspace -> loop (drop 1 typed)
      EraseAll -> loop ""
      _ -> loop typed

-- | Columns and rows.
terminalSize :: IO (Int, Int)
terminalSize = do
  answer <- withCreateProcess (proc "stty" ["size"]) { std_in = Inherit, std_out = CreatePipe, std_err = CreatePipe } $ \_ out _ running ->
    maybe (pure "") hGetLine' out <* waitForProcess running
  pure $ case map reads (words answer) of
    [[(high, "")], [(wide, "")]] | high > 0, wide > 0 -> (wide, high)
    _ -> (80, 24)
  where hGetLine' handle = hIsEOF handle >>= \done -> if done then pure "" else hGetLine handle

say :: Text -> IO ()
say = Text.putStr

clear :: IO ()
clear = say "\ESC[H\ESC[2J"

-- | Text from others must never control this terminal.
safe :: Text -> Text
safe = Text.map (\c -> if generalCategory c `elem` [Control, Format, Surrogate, LineSeparator, ParagraphSeparator] then ' ' else c)

-- | Break between words, so that no row is longer than this.
wrap :: Int -> Text -> [Text]
wrap wide = foldr' . Text.words
  where
    foldr' = \case
      [] -> []
      first : rest -> grow first rest
    grow row = \case
      word : rest
        | Text.length row + 1 + Text.length word <= wide -> grow (row <> " " <> word) rest
        | otherwise -> cut row <> grow word rest
      [] -> cut row
    cut row = if Text.length row <= wide then [row] else Text.chunksOf wide row

grey, bright, green, red, yellow :: Text -> Text
grey = painted "90"
bright = painted "1"
green = painted "32"
red = painted "31"
yellow = painted "33"

painted :: Text -> Text -> Text
painted code text = "\ESC[" <> code <> "m" <> text <> "\ESC[0m"

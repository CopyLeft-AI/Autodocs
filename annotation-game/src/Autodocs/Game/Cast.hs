-- | Reads asciinema recordings (asciicast versions 1, 2 and 3).
module Autodocs.Game.Cast (parseCast) where

import Autodocs.Game.Types
import Data.Aeson
import Data.Aeson.Types (Parser, parseMaybe)
import Data.ByteString.Lazy (ByteString)
import Data.ByteString.Lazy.Char8 qualified as Bytes
import Data.List (mapAccumL)
import Data.Maybe (mapMaybe)
import Data.Text (Text)

parseCast :: ByteString -> Either Text Recording
parseCast file = case filter isEntry (Bytes.lines file) of
  [] -> Left "The recording is empty."
  header : entries -> case decode header >>= parseMaybe readHeader of
    Just (number, width, height)
      | number `elem` [2, 3 :: Int] ->
          Right (Recording width height (timed (number == 3) (mapMaybe (\line -> decode line >>= parseMaybe readEntry) entries)))
    _ -> maybe (Left "This is not an asciinema recording.") Right (decode file >>= parseMaybe readVersion1)
  where
    isEntry line = not (Bytes.all (`elem` (" \t\r" :: String)) line) && Bytes.take 1 line /= "#"

readHeader :: Value -> Parser (Int, Int, Int)
readHeader = withObject "header" $ \o -> do
  number <- o .: "version"
  terminal <- if number == 3 then o .:? "term" .!= mempty else pure o
  (width, height) <- size terminal (if number == 3 then "cols" else "width") (if number == 3 then "rows" else "height")
  pure (number, width, height)

size :: Object -> Key -> Key -> Parser (Int, Int)
size o width height = (,) <$> side width 80 <*> side height 24
  where side key usual = max 1 . min 1000 <$> o .:? key .!= usual

readEntry :: Value -> Parser (Double, Text, Text)
readEntry = parseJSON

readVersion1 :: Value -> Parser Recording
readVersion1 = withObject "version 1" $ \o -> do
  output <- o .: "stdout"
  (width, height) <- size o "width" "height"
  pure (Recording width height (timed True [(delay, "o", text) | (delay, text) <- output]))

-- | Newer recordings give the time since the entry before.
timed :: Bool -> [(Double, Text, Text)] -> [Event]
timed relative = snd . mapAccumL place 0
  where
    place clock (seconds, code, text) =
      let now = if relative then clock + seconds else seconds
      in (now, Event (round (now * 1000)) (kindOf code) text)
    kindOf = \case
      "i" -> Typed
      "o" -> Shown
      _ -> Other

-- | The game itself: shows one event, asks one question, sends the answer.
module Autodocs.Game.Play (play) where

import Autodocs.Game.Api
import Autodocs.Game.Rules hiding (number, total)
import Autodocs.Game.Rules qualified as Rules
import Autodocs.Game.Screen hiding (Piece)
import Autodocs.Game.Terminal
import Autodocs.Game.Types
import Control.Exception (AsyncException (UserInterrupt), try, tryJust)
import Data.Foldable (for_)
import Data.List (foldl')
import Data.Set qualified as Set
import Data.Text (Text)
import Data.Text qualified as Text
import System.IO (hIsTerminalDevice, stdin)
import Text.Read (readMaybe)

play :: String -> IO ()
play address = do
  isTerminal <- hIsTerminalDevice stdin
  if not isTerminal then say "This game needs a terminal.\n" else do
    -- Ctrl+C is a normal way to leave: every answer is already saved.
    outcome <- tryJust (\e -> if e == UserInterrupt then Just () else Nothing) $ withTerminal $ do
      clear
      say (bright "AUTODOCS " <> "- the annotation game\n" <> grey (Text.pack address) <> "\n\n")
      reported (connect address) >>= \case
        Nothing -> pure ()
        Just server -> enter server
    either (\() -> say "\n\ESC[0mBye. Your answers are saved.\n") pure outcome

-- | Say what went wrong instead of ending the game.
reported :: IO a -> IO (Maybe a)
reported action = try action >>= \case
  Right result -> pure (Just result)
  Left problem -> Nothing <$ say (red (safe (message problem)) <> "\n")

enter :: Server -> IO ()
enter server = typeLine "Email: " "" >>= \case
  Nothing -> pure ()
  Just email -> do
    password <- askSecret "Password (not shown): "
    reported (signIn server email password) >>= \case
      Nothing -> enter server
      Just name -> say (green ("Hello " <> safe name <> "!") <> "\n") >> chooseRecording server

chooseRecording :: Server -> IO ()
chooseRecording server = reported (listPlayable server) >>= \case
  Nothing -> pure ()
  Just (_, []) -> say "You have no recording that you may annotate.\n"
  Just (score, recordings) -> ask score recordings
  where
    ask score found = do
      (wide, high) <- terminalSize
      let shown = take (max 5 (high - 10)) (zip [1 :: Int ..] found)
      say ("\n" <> scoreLine score <> "\n\n" <> bright "Which recording?" <> "\n")
      for_ shown $ \(place, entry) ->
        say (Text.justifyRight 4 ' ' (count place) <> "  " <> Text.take (wide - 34) (safe (title entry))
          <> grey ((if isOwner entry then "" else "  shared with you") <> (if answerCount entry > 0 then "  " <> count (answerCount entry) <> " answers" else "")) <> "\n")
      if length found > length shown then say (grey ("      and " <> count (length found - length shown) <> " more: type a part of the name") <> "\n") else pure ()
      typeLine "Number, part of the name, or Esc to leave: " "" >>= \case
        Nothing -> say "Bye. Your answers are saved.\n"
        Just reply
          | Just place <- readMaybe (Text.unpack reply), Just entry <- lookup place shown -> start server entry
          | matching@(_ : _) <- filter (Text.isInfixOf (Text.toLower reply) . Text.toLower . title) found -> case matching of
              [entry] -> start server entry
              _ -> ask score matching
          | otherwise -> say (yellow "No recording has this number or name." <> "\n") >> ask score found

count :: Int -> Text
count = Text.pack . show

scoreLine :: Score -> Text
scoreLine score = bright (count (points score) <> " points") <> "  " <> safe (rankName (rank score)) <> " " <> bar 20 (progress (rank score))
  <> maybe "" (\next -> grey (" " <> count (missing (rank score)) <> " to " <> safe next)) (nextRank (rank score))

bar :: Int -> Double -> Text
bar size part = "[" <> green (Text.replicate full "#") <> Text.replicate (size - full) "-" <> "]"
  where full = max 0 (min size (round (part * fromIntegral size)))

-- | What stays between two questions of one recording.
data Table = Table
  { server' :: Server
  , playable :: Playable
  , game :: Game
  , score' :: Score
  , news :: Text
  -- ^ What the last answer brought.
  , played :: (Int, Screen)
  -- ^ The screen before this time. Events come in order, so mostly it only goes forward.
  }

start :: Server -> Playable -> IO ()
start server entry = do
  say (grey "Loading the recording ..." <> "\n")
  loaded <- reported ((,,,) <$> loadRecording server key <*> loadSession server key <*> loadAnswered server key <*> listPlayable server)
  case loaded of
    Nothing -> chooseRecording server
    Just (tape, current, done, (score, _)) ->
      turn (Table server entry (Game tape current (Set.fromList done) Set.empty 0) score "" (0, blank (columns tape) (rows tape)))
  where key = playableId entry

turn :: Table -> IO ()
turn table = case nextTurn (game table) of
  Nothing -> do
    say ("\n" <> news table <> "\n" <> green "Nothing more to do in this recording." <> "\n")
    if Set.null (skipped (game table)) && skippedUntil (game table) == 0 then pure () else say (grey "What you skipped comes back next time." <> "\n")
    chooseRecording (server' table)
  Just next -> put table next

-- | Show what the question is about, and ask it.
put :: Table -> Turn -> IO ()
put table next = do
  (wide, high) <- terminalSize
  let wanted = case next of { Ask {} -> range (annotation next); Propose {} -> proposal next }
      (before, after) = replay (recording (game table)) (played table) wanted
      typed = typedIn (events (recording (game table))) wanted
      table' = table { played = before, news = "" }
  clear
  say (bright (Text.take (max 10 (wide - 50)) (safe (title (playable table)))) <> "  " <> place <> "\n")
  say (scoreLine (score' table) <> (if Text.null (news table) then "" else "  " <> news table) <> "\n")
  say (rule wide <> "\n")
  showEvent (wide, high) (marked after)
  say (rule wide <> "\n")
  if Text.null typed then pure () else say ("Typed: " <> green (short (2 * wide) (safe typed)) <> "\n")
  case next of
    Ask {} -> askAbout table' next
    Propose {} -> askProposal table' next
  where
    place = case next of
      Ask { Rules.number = here, Rules.total = all', annotation = note, steps = wanted } ->
        grey ("event " <> count here <> " of " <> count all') <> " " <> bar 6 (fromIntegral (length (filter (isDone (game table) note) wanted)) / fromIntegral (length wanted))
      Propose {} -> grey "new event"

rule :: Int -> Text
rule wide = grey (Text.replicate wide "-")

short :: Int -> Text -> Text
short most text = if Text.length text > most then Text.take (most - 4) text <> " ..." else text

-- | The screen before the event, and after it with everything new marked.
replay :: Recording -> (Int, Screen) -> Range -> ((Int, Screen), Screen)
replay tape (known, screen) (Range a b) = ((a, before), onto before (within a (b + 1)))
  where
    (since, earlier) = if known <= a then (known, screen) else (0, blank (columns tape) (rows tape))
    before = startMarking (onto earlier (within since a))
    within low high = [content event | event <- events tape, kind event == Shown, time event >= low, time event < high]
    onto = foldl' feed

showEvent :: (Int, Int) -> [Line] -> IO ()
showEvent (wide, high) seen
  | not (any isFresh seen) = mapM_ row seen >> say (yellow "(nothing changed on the screen)" <> "\n")
  | length seen <= space = mapM_ row seen
  | otherwise = do
      let top = space `div` 2
          bottom = space - top - 1
      mapM_ row (take top seen)
      say (yellow ("   ... " <> count (length seen - top - bottom) <> " more rows ...") <> "\n")
      mapM_ row (drop (length seen - bottom) seen)
  where
    space = max 4 (high - 14)
    row line = say (paint wide line <> "\n")

-- | Send an answer, then read the annotations again: others may have changed them too.
answerWith :: Table -> Maybe Annotation -> Answer -> IO ()
answerWith table note answer = do
  sent <- try (send (server' table) key note answer)
  case sent of
    Left problem | status problem == 0 || status problem == 401 -> do
      say (red (safe (message problem)) <> "\n" <> bright "[r]" <> " try again   " <> bright "[q]" <> " leave\n")
      chooseKey "rq" >>= \case
        'r' -> answerWith table note answer
        _ -> pure ()
    Left problem -> again table { news = red (safe (message problem)) }
    Right (gained, score) -> again table { score' = score, news = praise gained score }
  where
    key = playableId (playable table)
    praise gained score
      | rankName (rank score) /= rankName (rank (score' table)) = yellow ("+" <> count gained <> "  NEW RANK: " <> safe (rankName (rank score)) <> "!")
      | gained > 0 = green ("+" <> count gained)
      | otherwise = grey "+0, this question already gave points"
    again next = reported ((,) <$> loadSession (server' table) key <*> loadAnswered (server' table) key) >>= \case
      Nothing -> chooseRecording (server' table)
      Just (current, done) -> turn next { game = (game table) { session = current, answered = Set.fromList done } }

leaveOut :: Table -> Turn -> IO ()
leaveOut table next = turn table { game = change (game table) }
  where
    change now = case next of
      Ask { annotation = note } -> now { skipped = Set.insert (annotationId note) (skipped now) }
      Propose { proposal = Range _ end } -> now { skippedUntil = end + 1 }

askAbout :: Table -> Turn -> IO ()
askAbout table next@Ask { annotation = note, asked = step } = do
  (wide, _) <- terminalSize
  let text = if Text.null (label note) then grey "(no text yet)" else Text.intercalate "\n            " (wrap (wide - 13) (safe (label note)))
  say ("Annotation: " <> text <> maybe "" (\name -> grey ("  (" <> safe name <> ")")) (if step == WhichProgram then Nothing else program note) <> "\n\n")
  loop
  where
    note' = Just note
    loop = case step of
      IsOneEvent -> do
        for_ (previous next) $ \other -> say (grey ("Before it:  " <> short 70 (safe (label other))) <> "\n")
        question' "Is this exactly one step?" (("y", "yes") : ("c", "cut it in two") : [("j", "join with the one before") | Just _ <- [previous next]]) $ \case
          'c' -> cut
          'j' -> maybe loop (answerWith table note' . JoinWith) (previous next)
          _ -> answerWith table note' Agree
      IsTextRight
        | Text.null (label note) -> question' "What happens here?" [("t", "type it")] (const write)
        | otherwise -> question' "Does the text say what happens?" [("y", "yes"), ("t", "type a better one")] $ \case
            't' -> write
            _ -> answerWith table note' (SetText (label note))
      WhichMark -> question' ("Is it an error, the repair of one, or neither?" <> now (markName <$> mark note)) [("e", "error"), ("r", "repair"), ("n", "neither")] $ \case
        'e' -> answerWith table note' (SetMark (Just Mistake))
        'r' -> answerWith table note' (SetMark (Just Repair))
        _ -> answerWith table note' (SetMark Nothing)
      WhichProgram -> case program note of
        Just name -> question' ("Is " <> bright (safe name) <> " the program that speaks here?") [("y", "yes"), ("t", "type the right name"), ("u", "nobody can know")] $ \case
          't' -> name' ""
          'u' -> answerWith table note' (SetProgram "unknown")
          _ -> answerWith table note' (SetProgram name)
        Nothing -> question' "Which program speaks here?" [("t", "type its name"), ("u", "nobody can know")] $ \case
          'u' -> answerWith table note' (SetProgram "unknown")
          _ -> name' ""
    now = maybe "" (\name -> grey ("  now: " <> name))
    markName = \case { Mistake -> "error"; Repair -> "repair" }
    write = typeLine "Text: " (label note) >>= \case
      Just new | not (Text.null new) -> answerWith table note' (SetText new)
      _ -> loop
    name' given = typeLine "Program: " given >>= \case
      Just new | Text.null new -> loop
               | Text.length new > 40 -> say (yellow "At most 40 characters." <> "\n") >> name' (Text.take 40 new)
               | otherwise -> answerWith table note' (SetProgram new)
      Nothing -> loop
    cut = choosePlace table (range note) "Where does the second step begin?" >>= maybe loop (answerWith table note' . CutAt)
    question' = chooseAnswer table next
askAbout table next = askProposal table next

askProposal :: Table -> Turn -> IO ()
askProposal table next@Propose { proposal = wanted, onLayer = layer } = do
  say (grey "Nobody has annotated this yet." <> "\n\n")
  loop
  where
    tape = events (recording (game table))
    made = map range (eventsOf (session (game table)))
    longer = extend tape made wanted
    loop = chooseAnswer table next "Is this exactly one step?" ([("y", "yes, make it an event"), ("c", "only the first part")] <> [("g", "it goes on") | longer /= wanted]) $ \case
      'c' -> choosePlace table wanted "Where does the next step begin?" >>= maybe loop (\place -> look wanted { to = place - 1 })
      'g' -> look longer
      _ -> answerWith table Nothing (Make wanted layer)
    -- Shown again with its new end, before anything is made.
    look changed = put table next { proposal = changed }
askProposal table next = askAbout table next

chooseAnswer :: Table -> Turn -> Text -> [(Text, Text)] -> (Char -> IO ()) -> IO ()
chooseAnswer table next prompt options react = do
  say (bright prompt <> "\n")
  (wide, _) <- terminalSize
  let every = options <> [("s", "skip"), ("l", "other recording"), ("q", "quit")]
      -- A new row when the next choice does not fit.
      choice (used, text) (key, meaning) =
        let size = Text.length key + Text.length meaning + 3
            item = bright ("[" <> key <> "]") <> " " <> meaning
        in if used > 0 && used + 3 + size > wide then (size, text <> "\n" <> item) else (used + 3 + size, text <> (if used > 0 then "   " else "") <> item)
  say (snd (foldl' choice (0 :: Int, "") every) <> "\n")
  chooseKey (concatMap (Text.unpack . fst) options <> "slq") >>= \case
    's' -> leaveOut table next
    'l' -> chooseRecording (server' table)
    'q' -> say ("\nBye. Your answers are saved: " <> scoreLine (score' table) <> "\n")
    key -> react key

-- | Pick one of the places where this range can be cut.
choosePlace :: Table -> Range -> Text -> IO (Maybe Int)
choosePlace table wanted prompt = case drop 1 (piecesOf (events (recording (game table))) wanted) of
  [] -> Nothing <$ say (yellow "There is no place to cut it: everything came at once." <> "\n\n")
  places -> do
    (wide, _) <- terminalSize
    for_ (zip [1 :: Int ..] places) $ \(place, piece) ->
      say (Text.justifyRight 4 ' ' (count place) <> "  " <> (if by piece == Person then green "typed " else grey "shown ") <> short (max 20 (wide - 16)) (safe (preview piece)) <> "\n")
    ask places
  where
    ask places = typeLine (prompt <> " Number, or Esc: ") "" >>= \case
      Nothing -> pure Nothing
      Just reply | Just place <- readMaybe (Text.unpack reply), place >= 1, place <= length places -> pure (Just (at (places !! (place - 1))))
                 | otherwise -> ask places

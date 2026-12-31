-- | What the game knows about a recording and its annotations.
module Autodocs.Game.Types
  ( Annotation (..), Origin (..), Mark (..), Layer (..), Session (..)
  , Question (..), questionName, Answered (..)
  , Playable (..), Score (..), Rank (..)
  , Event (..), Kind (..), Recording (..), Range (..), inside
  ) where

import Data.Aeson
import Data.Aeson.Types (Parser)
import Data.Text (Text)

data Origin = Ai | Human | Imported deriving (Eq, Show)

data Mark = Mistake | Repair deriving (Eq, Show)

-- | Times are milliseconds from the start of the recording; both ends belong to the range.
data Range = Range { from :: Int, to :: Int } deriving (Eq, Show)

inside :: Range -> Int -> Bool
inside (Range a b) time = a <= time && time <= b

data Annotation = Annotation
  { annotationId :: Text
  , layerId :: Text
  , range :: Range
  , label :: Text
  , depth :: Maybe Int
  , mark :: Maybe Mark
  , program :: Maybe Text
  , origin :: Origin
  , version :: Int
  } deriving (Eq, Show)

data Layer = Layer { layerKey :: Text, layerTitle :: Text, position :: Int } deriving (Eq, Show)

data Session = Session { layers :: [Layer], annotations :: [Annotation] } deriving (Eq, Show)

-- | The steps that bring an event closer to done, in the order in which they are asked.
data Question = IsOneEvent | IsTextRight | WhichMark | WhichProgram deriving (Eq, Ord, Show, Enum, Bounded)

questionName :: Question -> Text
questionName = \case
  IsOneEvent -> "event"
  IsTextRight -> "text"
  WhichMark -> "mark"
  WhichProgram -> "program"

data Answered = Answered { about :: Text, question :: Question } deriving (Eq, Ord, Show)

-- | A recording whose annotations this person may change.
data Playable = Playable { playableId :: Text, title :: Text, isOwner :: Bool, answerCount :: Int } deriving (Eq, Show)

data Rank = Rank { rankName :: Text, nextRank :: Maybe Text, missing :: Int, progress :: Double } deriving (Eq, Show)

data Score = Score { points :: Int, today :: Int, rank :: Rank } deriving (Eq, Show)

data Kind = Typed | Shown | Other deriving (Eq, Show)

data Event = Event { time :: Int, kind :: Kind, content :: Text } deriving (Eq, Show)

data Recording = Recording { columns :: Int, rows :: Int, events :: [Event] } deriving (Eq, Show)

milliseconds :: Object -> Key -> Parser Int
milliseconds o key = round <$> (o .: key :: Parser Double)

instance FromJSON Origin where
  parseJSON = withText "origin" $ \case
    "ai" -> pure Ai
    "human" -> pure Human
    "imported" -> pure Imported
    other -> fail ("unknown origin " <> show other)

instance FromJSON Mark where
  parseJSON = withText "mark" $ \case
    "error" -> pure Mistake
    "repair" -> pure Repair
    other -> fail ("unknown mark " <> show other)

instance ToJSON Mark where
  toJSON = \case
    Mistake -> "error"
    Repair -> "repair"

instance FromJSON Annotation where
  parseJSON = withObject "annotation" $ \o -> Annotation
    <$> o .: "id" <*> o .: "layerId"
    <*> (Range <$> milliseconds o "startMs" <*> milliseconds o "endMs")
    <*> o .: "text" <*> o .:? "depth" <*> o .:? "mark" <*> o .:? "program" <*> o .: "origin" <*> o .: "version"

instance FromJSON Layer where
  parseJSON = withObject "timeline" $ \o -> Layer <$> o .: "id" <*> o .: "title" <*> o .: "position"

instance FromJSON Session where
  parseJSON = withObject "answer" $ \o -> do
    session <- o .: "session"
    Session <$> session .: "layers" <*> session .: "annotations"

instance FromJSON Question where
  parseJSON = withText "question" $ \name ->
    case [question' | question' <- [minBound ..], questionName question' == name] of
      found : _ -> pure found
      [] -> fail ("unknown question " <> show name)

instance FromJSON Answered where
  parseJSON = withObject "answered question" $ \o -> Answered <$> o .: "annotationId" <*> o .: "question"

instance FromJSON Playable where
  parseJSON = withObject "recording" $ \o -> Playable <$> o .: "id" <*> o .: "title" <*> o .: "isOwner" <*> o .: "answers"

instance FromJSON Rank where
  parseJSON = withObject "rank" $ \o -> Rank <$> o .: "name" <*> o .:? "next" <*> o .: "missing" <*> o .: "progress"

instance FromJSON Score where
  parseJSON = withObject "score" $ \o -> Score <$> o .: "points" <*> o .: "today" <*> o .: "rank"

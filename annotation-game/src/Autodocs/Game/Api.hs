-- | Talks to the Autodocs web app as the signed-in person. The password is never stored.
module Autodocs.Game.Api
  ( Server, Problem (..), connect, signIn
  , listPlayable, loadSession, loadRecording, loadAnswered
  , Answer (..), send
  ) where

import Autodocs.Game.Cast (parseCast)
import Autodocs.Game.Types
import Control.Exception (Exception, throwIO, try)
import Data.Aeson
import Data.Aeson.Types (Pair, Parser, parseEither)
import Data.ByteString.Char8 qualified as Bytes
import Data.ByteString.Lazy qualified as Lazy
import Data.IORef
import Data.Text (Text)
import Data.Text qualified as Text
import Data.Text.Encoding (encodeUtf8)
import Network.HTTP.Client
import Network.HTTP.Client.TLS (tlsManagerSettings)
import Network.HTTP.Types (statusCode)

data Problem = Problem { status :: Int, message :: Text } deriving Show

instance Exception Problem

data Server = Server { manager :: Manager, base :: Request, cookies :: IORef CookieJar, isLocal :: Bool }

connect :: String -> IO Server
connect address = do
  parsed <- maybe (throwIO (Problem 0 "This is not an address.")) pure (parseRequest address)
  let local = host parsed `elem` ["localhost", "127.0.0.1", "[::1]", "::1"]
  if secure parsed || local
    then Server <$> newManager tlsManagerSettings { managerResponseTimeout = responseTimeoutMicro 60_000_000 }
           <*> pure parsed { redirectCount = 0, checkResponse = \_ _ -> pure () } <*> newIORef mempty <*> pure local
    else throwIO (Problem 0 "Without https, others could read your password. Please use https://")

raw :: Server -> Bytes.ByteString -> Bytes.ByteString -> Maybe Value -> IO (Response Lazy.ByteString)
raw server verb target sent = do
  jar <- readIORef (cookies server)
  let request = (base server)
        { method = verb, path = target, queryString = "", cookieJar = Just jar
        , requestHeaders = [("Content-Type", "application/json"), ("Accept", "application/json, application/x-asciicast")]
        , requestBody = RequestBodyLBS (maybe "" encode sent) }
  answer <- try (httpLbs request (manager server)) >>= either unreachable pure
  -- A web app on this computer has no https, but marks its cookies as if it had.
  let relaxed cookie = if isLocal server then cookie { cookie_secure_only = False } else cookie
  writeIORef (cookies server) (createCookieJar (map relaxed (destroyCookieJar (responseCookieJar answer))))
  pure answer
  where
    -- The exception itself could show cookies, so only its kind is told.
    unreachable problem = throwIO $ Problem 0 $ "Could not reach " <> Text.pack (Bytes.unpack (host (base server))) <> case problem of
      HttpExceptionRequest _ ResponseTimeout -> ": no answer within a minute."
      HttpExceptionRequest _ ConnectionTimeout -> ": no connection."
      HttpExceptionRequest _ (InternalException _) -> ": the secure connection failed."
      _ -> "."

-- | Ask again once when the sign-in had to be renewed.
call :: Server -> Bytes.ByteString -> Bytes.ByteString -> Maybe Value -> IO Lazy.ByteString
call server verb target sent = do
  answer <- raw server verb target sent
  final <- if code answer == 401 && target /= signInPath
    then raw server "GET" "/api/auth/me" Nothing >> raw server verb target sent
    else pure answer
  if code final >= 200 && code final < 300 then pure (responseBody final) else throwIO (Problem (code final) (reason final))
  where
    code = statusCode . responseStatus
    reason answer = case eitherDecode (responseBody answer) >>= parseEither (withObject "problem" (.: "message")) of
      Right text -> text
      Left _ -> "The web app answered with status " <> Text.pack (show (code answer)) <> ". Does it know the game already?"

signInPath :: Bytes.ByteString
signInPath = "/api/auth/login"

understood :: (Value -> Parser a) -> Lazy.ByteString -> IO a
understood parser body = either (const (throwIO (Problem 0 "The answer of the web app has another form than expected. Is the game older than the web app?"))) pure (eitherDecode body >>= parseEither parser)

-- | Returns the name of the person.
signIn :: Server -> Text -> Text -> IO Text
signIn server email password =
  call server "POST" signInPath (Just (object ["email" .= email, "password" .= password]))
    >>= understood (withObject "answer" (\o -> o .: "user" >>= (.: "name")))

listPlayable :: Server -> IO (Score, [Playable])
listPlayable server = call server "GET" "/api/game" Nothing >>= understood (withObject "answer" (\o -> (,) <$> o .: "score" <*> o .: "sessions"))

sessionPath :: Text -> Bytes.ByteString
sessionPath key = "/api/terminal-sessions/" <> encodeUtf8 key

loadSession :: Server -> Text -> IO Session
loadSession server key = call server "GET" (sessionPath key) Nothing >>= understood parseJSON

loadRecording :: Server -> Text -> IO Recording
loadRecording server key = call server "GET" (sessionPath key <> "/recording") Nothing >>= either (throwIO . Problem 0) pure . parseCast

loadAnswered :: Server -> Text -> IO [Answered]
loadAnswered server key = call server "GET" (gamePath key) Nothing >>= understood (withObject "answer" (.: "answered"))

gamePath :: Text -> Bytes.ByteString
gamePath key = "/api/game/" <> encodeUtf8 key

data Answer
  = Agree
  | CutAt Int
  | JoinWith Annotation
  | SetText Text
  | SetMark (Maybe Mark)
  | SetProgram Text
  | Make Range (Maybe Text)
  deriving (Eq, Show)

-- | Changes the annotation at once; returns the points for this answer and the new score.
send :: Server -> Text -> Maybe Annotation -> Answer -> IO (Int, Score)
send server key note answer =
  call server "POST" (gamePath key) (Just (object (target <> given))) >>= understood (withObject "answer" (\o -> (,) <$> o .: "points" <*> o .: "score"))
  where
    target = maybe [] (\n -> ["annotationId" .= annotationId n, "expectedVersion" .= version n]) note
    given :: [Pair]
    given = case answer of
      Agree -> [asks IsOneEvent, "answer" .= text "yes"]
      CutAt place -> [asks IsOneEvent, "answer" .= text "split", "atMs" .= place]
      JoinWith other -> [asks IsOneEvent, "answer" .= text "join", "previousId" .= annotationId other]
      SetText new -> [asks IsTextRight, "text" .= new]
      SetMark new -> [asks WhichMark, "mark" .= new]
      SetProgram new -> [asks WhichProgram, "program" .= new]
      Make (Range a b) layer -> ["answer" .= text "create", "startMs" .= a, "endMs" .= b, "layerId" .= layer]
    asks step = "question" .= questionName step
    text :: Text -> Text
    text = id

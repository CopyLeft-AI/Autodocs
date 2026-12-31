module Main (main) where

import Autodocs.Game.Play (play)
import System.Environment (getArgs)
import System.Exit (die)

main :: IO ()
main = getArgs >>= \case
  [] -> play "https://autodocs.claif.de"
  [address] | take 4 address == "http" -> play address
  _ -> die "Usage: annotation-game [https://address-of-autodocs]"

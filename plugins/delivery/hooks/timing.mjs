import {readFileSync} from 'node:fs'
import {end} from '../scripts/timing.mjs'

try{end(JSON.parse(readFileSync(0,'utf8')))}catch{} // Passive Stop hook. Never prolong a turn.

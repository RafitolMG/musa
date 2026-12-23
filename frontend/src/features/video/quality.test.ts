import { test } from 'node:test'
import assert from 'node:assert/strict'
import { levelFor, masterAudio, masterLevels, parseQuality, qualityChoices, qualityOf, withMaxHeight, type Level } from './quality.ts'

// The renditions of a real YouTube master as the server serves it, in its order.
const MASTER = `#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:URI="233.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="234.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-STREAM-INF:BANDWIDTH=343738,CODECS="avc1.4D4015,mp4a.40.5",RESOLUTION=426x240,FRAME-RATE=30,AUDIO="233"
229.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=428191,CODECS="avc1.4D4015,mp4a.40.2",RESOLUTION=426x240,FRAME-RATE=30,AUDIO="234"
229.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=835658,CODECS="avc1.4D401E,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=30,AUDIO="234"
230.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1371146,CODECS="avc1.4D401F,mp4a.40.2",RESOLUTION=854x480,FRAME-RATE=30,AUDIO="234"
231.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=202453,CODECS="avc1.4D400C,mp4a.40.5",RESOLUTION=256x144,FRAME-RATE=30,AUDIO="233"
269.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=3000000,BANDWIDTH=3860064,CODECS="avc1.4D4020,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=60,AUDIO="234"
311.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6320542,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="234"
312.m3u8
`

const levels = masterLevels(MASTER)

test('the master playlist lists its renditions', () => {
  assert.equal(levels.length, 7)
  assert.deepEqual(levels[5], { width: 1280, height: 720, bitrate: 3860064 })
  assert.deepEqual(masterLevels('#EXTM3U\n'), [])
})

test('a rendition goes by the 16:9 frame it fits in', () => {
  assert.equal(qualityOf(1920, 1080), 1080)
  assert.equal(qualityOf(1920, 800), 1080)
  assert.equal(qualityOf(1280, 534), 720)
  assert.equal(qualityOf(854, 480), 480)
  assert.equal(qualityOf(426, 240), 240)
  assert.equal(qualityOf(608, 1080), 1080)
})

test('the menu offers the qualities the video has, best first', () => {
  assert.deepEqual(qualityChoices(levels), [1080, 720, 480, 360])
  assert.deepEqual(qualityChoices(levels.filter((l) => l.height <= 480)), [480, 360])
  assert.deepEqual(qualityChoices([{ width: 256, height: 144, bitrate: 1 }]), [])
})

test('each quality picks its best rendition', () => {
  assert.equal(levelFor(levels, null), -1)
  assert.equal(levelFor(levels, 1080), 6)
  assert.equal(levelFor(levels, 720), 5)
  assert.equal(levelFor(levels, 360), 2)
})

test('a quality the video lacks falls to the best one below, or the smallest', () => {
  const small: Level[] = [
    { width: 426, height: 240, bitrate: 400 },
    { width: 640, height: 360, bitrate: 800 },
  ]
  assert.equal(levelFor(small, 720), 1)
  const big: Level[] = [
    { width: 1920, height: 1080, bitrate: 6000 },
    { width: 1280, height: 720, bitrate: 3000 },
  ]
  assert.equal(levelFor(big, 360), 1)
  assert.equal(levelFor([], 720), -1)
})

test('WebKit is told the cap in the URL', () => {
  assert.equal(withMaxHeight('/api/video/x/p/t/master.m3u8', null), '/api/video/x/p/t/master.m3u8')
  assert.equal(withMaxHeight('/api/video/x/p/t/master.m3u8', 720), '/api/video/x/p/t/master.m3u8?max_height=720')
  assert.equal(withMaxHeight('/m.m3u8?a=1', 480), '/m.m3u8?a=1&max_height=480')
})

test('only a known quality is kept from last time', () => {
  assert.equal(parseQuality('720'), 720)
  assert.equal(parseQuality(null), null)
  assert.equal(parseQuality('auto'), null)
  assert.equal(parseQuality('1440'), null)
})

test("the sound alone is the best rendition's audio", () => {
  assert.equal(masterAudio(MASTER), '234.m3u8')
  const heOnly = `#EXTM3U
#EXT-X-MEDIA:URI="233.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="234.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-STREAM-INF:BANDWIDTH=202453,RESOLUTION=256x144,AUDIO="234"
269.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=343738,RESOLUTION=426x240,AUDIO="233"
229.m3u8
`
  assert.equal(masterAudio(heOnly), '233.m3u8')
  assert.equal(masterAudio('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\n230.m3u8\n'), null)
})

test('of a group with several audio tracks, the default one', () => {
  const dubbed = `#EXTM3U
#EXT-X-MEDIA:URI="234-dub.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Dubbed",DEFAULT=NO,AUTOSELECT=YES
#EXT-X-MEDIA:URI="234.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-STREAM-INF:BANDWIDTH=835658,RESOLUTION=640x360,AUDIO="234"
230.m3u8
`
  assert.equal(masterAudio(dubbed), '234.m3u8')
})

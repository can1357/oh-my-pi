Look closely at part of a video: frames at the rate and size you choose, plus the real sound if you can hear audio. It also lists when and where the picture changed, measured at up to 30 frames per second, and when there was sound.

`read` gives an overview; use this for motion, quick events, small text or sounds.
- Start with the whole part at a low `fps`: the measured lists already give exact times and areas, those of picture changes for parts of up to {{maxComparedMinutes}} minutes. Then narrow `start` and `end`, raise `fps` or `size`, or pass a changed area as `crop`.
- One call returns at most {{maxFrames}} pictures, or a clip of up to {{maxClipFrames}} frames, no more than {{maxClipFps}} a second, if you take video. Equal pictures in a row are sent once.
- Trust measured times over what you hear or see between frames.

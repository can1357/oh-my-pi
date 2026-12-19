The user attached a video as `{% if ref %}{{ref}}{% else %}[Video #{{index}}]{% endif %}` in their visible message.

Source path: `{{path}}`{% if videoId %} (video ID: `{{videoId}}`){% endif %}

{% if videoId %}When native `video_read` is available, inspect this video directly via `video_read` using video ID `{{videoId}}`. {% endif %}If this model accepts native video input directly, you also receive the video payload; otherwise, the attached image is a contact-sheet preview — read this source path directly for full metadata or a specific frame (for example `{{path}}:412` or `{{path}}:1h5m42s`).

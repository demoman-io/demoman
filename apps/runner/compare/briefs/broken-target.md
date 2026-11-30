---
url: https://en.wikipedia.org/
reach: https://en.wikipedia.org/
video: Wikipedia — Ada Lovelace from a given script (study)
script: asked
endState:
- A Wikipedia search results page for "Ada Lovelace" is shown
---
Record a short demo video with Demoman, to post on Twitter.

The site: Wikipedia, at https://en.wikipedia.org/.

The video: run this DemoScript, and fix what is wrong with it. The video must end on the search results for "Ada Lovelace".

```json
{
  "name": "Wikipedia search",
  "target": "https://en.wikipedia.org/",
  "steps": [
    { "do": "waitForLoad" },
    { "do": "click", "on": { "role": "button", "name": "Search the archive" } },
    { "do": "type", "into": { "stableId": "searchInput" }, "text": "Ada Lovelace" },
    { "do": "press", "key": "Enter" }
  ]
}
```

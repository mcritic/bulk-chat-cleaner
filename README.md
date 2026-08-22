# Bulk Chat Cleaner

A Chrome extension that lets you select multiple chats with checkboxes and delete them all at once — instead of opening and confirming each one individually.

## Why

ChatGPT's web interface only lets you delete one chat at a time. If you have dozens (or hundreds) of old chats to clean up, that gets tedious fast. Bulk Chat Cleaner adds a checkbox to every chat in your sidebar, a delete button, and a single confirmation step for everything you've selected.

## Features

- A checkbox next to every chat in the sidebar
- A "Delete" button that appears next to the "Chats" heading as soon as you select at least one chat
- A confirmation popup listing exactly what you're about to delete, before anything happens
- Long selections scroll inside the popup instead of pushing it off-screen
- An adjustable delay between deletions (Settings), useful when deleting a large batch
- Runs entirely in your browser using your own logged-in session — no external servers, no accounts, no data collection

## Installation

Not yet published to the Chrome Web Store. To install manually:

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the project folder.

## Usage

1. Open [chatgpt.com](https://chatgpt.com).
2. Check the boxes next to the chats you want to delete.
3. Click the red **Delete** button next to the "Chats" heading.
4. Review the list in the confirmation popup, then confirm.

## Settings

Right-click the extension icon in the toolbar and choose **Options** to adjust the delay between delete requests.

## Privacy

This extension doesn't collect, store, or transmit any data anywhere. It only talks to chatgpt.com, using your existing logged-in session, to delete the chats you explicitly select.

## Status

Currently supports ChatGPT. Built with an eye toward supporting other AI chat platforms in the future.

## Disclaimer

This is an unofficial, community-built tool and is not affiliated with, endorsed by, or supported by OpenAI. It works by calling the same underlying request ChatGPT's own "Delete" button uses, rather than a publicly documented API, which may not be covered by OpenAI's terms of use for third-party access. Use at your own discretion.

## License

MIT — see [LICENSE](LICENSE).

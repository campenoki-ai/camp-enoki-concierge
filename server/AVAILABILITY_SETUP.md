# Live availability in the AI Concierge

Lets the chatbot answer "are you available on Jan 15?" from the **real booking
calendar** — instantly, free (no AI credits), and always current.

Before this, the welcome message promised "Availability inquiries" but nothing
could actually check a date: the FAQ engine only knows static text, and the AI
would have been guessing.

---

## How it works

```
Guest: "available ba sa Jan 17?"
   |
   v
availability.js  -- reads -->  booking app  ?api=availability
   |                           (live Bookings sheet)
   v
"Good news - Jan 17 is still open! Available: Teepee Hut A, ..."  [Book Now]
```

The feed carries **no guest data** — only which accommodation is occupied on
which dates. No names, no contact details, no amounts. That is why it is safe
to expose without a password.

---

## One-time setup

### 1. Deploy the booking app

The booking app's `Code.gs` needs the version that has `?api=availability`
(see `doGet` and `publicAvailability_`).

In the Apps Script editor:

**Deploy -> Manage deployments -> pencil (edit) -> Version: New version -> Deploy**

> **Do NOT use "New deployment".** That creates a *different* `/exec` URL and
> breaks the phone home-screen launcher.

### 2. Check it worked

Open your `/exec` URL with `?api=availability` on the end, e.g.

```
https://script.google.com/macros/s/AKfycby1.../exec?api=availability
```

- **Before deploying:** you see the normal booking portal page.
- **After deploying:** you see raw text starting with `{"generated":"2027-...`

That raw text *is* the feed. It working looks like a wall of data, not a page.

### 3. Paste the URL into the concierge

Admin -> **Site Settings** -> **"Booking app /exec URL (for live availability)"**
-> paste the plain `/exec` URL (no `?api=availability` on the end) -> Save ->
Publish.

Leave it blank to switch the feature off; the chat keeps working normally.

---

## What the guest can ask

All of these work, in English, Tagalog or Taglish:

| Guest types | Understood as |
|---|---|
| `available ba sa Jan 15` | 1 night, Jan 15 |
| `is January 15 2027 free` | 1 night, Jan 15 2027 |
| `available Jan 15-17` | Jan 15 -> 17 (2 nights) |
| `bakante ba Dec 24 hanggang 26` | Dec 24 -> 26 (2 nights) |
| `available Dec 30 to Jan 2` | crosses into the new year correctly |
| `available bukas` / `tomorrow` | tomorrow night |
| `available this weekend` | the coming Saturday night |
| `available next Friday` | next Friday night |
| `3/4/2027`, `2027-03-04` | Mar 4 2027 |
| `may bakante ba kayo?` (no date) | asks which date |

A bare date with no year means the **next** one — in January, "Dec 25" is this
coming December, not last.

---

## Things that are deliberately NOT treated as availability questions

- `is the kayak available` — amenities and add-ons pass through to the FAQ/AI
- `how do I book` — no date, and not a calendar question
- `how much per night` — pricing, handled by the FAQ

---

## Checkout day is free

A booking of **Jan 15 -> Jan 17** means the guest sleeps the 15th and 16th and
leaves at noon on the 17th. So the 17th is offered as available. This matches
how the booking app itself prevents double-bookings.

---

## Freshness

The feed is cached 2 minutes on the server and 2 minutes in the guest's browser.
The server cache is **dropped immediately** whenever a booking or accommodation
changes, so the chatbot can never tell a guest a date is open seconds after it
was taken.

---

## If the feed is unreachable

The chat silently falls back to the normal FAQ/AI answer. Guests never see an
error. If availability answers stop working, check in this order:

1. Is the `/exec?api=availability` URL still returning `{...}`?
2. Is the URL still pasted in Admin -> Site Settings?
3. Was the booking app redeployed with **New version** (not New deployment)?

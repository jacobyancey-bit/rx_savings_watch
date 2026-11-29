# Security

## Reporting a problem

Email **support@danglingdicestudios.com** with "Security" in the subject. Please include what you found and how to reproduce it, and don't test against other people's data. We'll reply within 3 business days.

## What we protect

Rx Savings Watch is built so that there's very little to leak:

- Medication lists, reminders, refill dates, notes and settings stay on the user's device.
- The server receives drug codes (RxNorm RxCUIs) and search text only in POST bodies over HTTPS, never in URLs. Update checks are padded with decoy codes. Requests carry no account, name or device ID. `server/tests/privacy_routes.test.js` keeps it that way.
- The app has no ad networks, analytics SDKs or tracking. Fonts are bundled in the app, so no font requests go to Google.
- Third parties that receive any data are listed in the privacy policy: https://dangling-dice-studios.com/rx-savings-watch/privacy.html

## If a breach happens

Treat any of these as a possible breach of health information:
- someone gains access to the server, its database or its logs;
- a code change sends medication data to a party the privacy policy doesn't list, for example a new SDK or a misconfigured log;
- a third party we use reports an incident.

The FTC Health Breach Notification Rule (16 CFR Part 318) applies to health apps like this one. It covers unauthorized disclosures, not only hacks. Its deadlines run from the day the breach is discovered, or should reasonably have been discovered.

1. **Contain it (day 0).**
   - Rotate secrets: admin keys, the Stripe, Resend and RevenueCat keys, and push (VAPID) keys.
   - Revoke access.
   - Remove or disable whatever caused the disclosure.
   - Keep logs and evidence; don't delete them.
2. **Work out the scope (first week).**
   - What data was involved, how many people were affected, and in which states.
   - Which third parties received it.
   - Write the facts down with dates.
3. **Notify affected people within 60 calendar days.**
   - Notify them without unreasonable delay; the 60 days is the outer limit.
   - Rx has no accounts or email addresses, so this will usually be substitute notice: a prominent notice on the website and in the app, plus notice in major media where affected people likely live. Check 16 CFR 318.5 for the exact terms.
   - Say what happened, what information was involved, which third parties got it, what people can do, and how to contact us.
4. **Tell the FTC.**
   - 500 or more people affected: notify the FTC at the same time as the individuals, using the form at ftc.gov.
   - Fewer than 500: log it, and send the year's log to the FTC within 60 days after the end of the calendar year.
5. **Tell the media if 500 or more residents of one state are affected.**
6. **Follow up.**
   - Fix the cause.
   - Add a test that would have caught it.
   - Update the privacy policy if anything about the data flows changed.

Get legal advice early in any real incident. This plan is a checklist, not legal advice.

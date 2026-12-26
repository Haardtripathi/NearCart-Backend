import env from '../config/env'
import { escapeHtml } from '../utils/html'

/**
 * The privacy policy and the terms, as plain pages the three apps and the websites link to.
 * Everything in them describes what the code does today: change the text with the code.
 */

const CHANGED = '26 December 2026'

type Section = [title: string, lines: string[]]

const PRIVACY: Section[] = [
  ['When you order as a customer', [
    'We keep your name, email address, phone number and saved addresses with their place on the map. Your password is stored scrambled, so nobody can read it.',
    'We keep your orders with your notes, photos, chats, ratings and requests for help.',
    'The app reads the place of your phone only when you allow it, to show shops nearby and to fill in an address. It does not do that in the background.',
    'If you ask us to tell you when a shop delivers to you, we keep that place, about 100 metres exact, until you hear from us or take it back, for 180 days at most.',
    'If you search for something and no shop nearby has it, we keep the word for 30 days. Shops see how many people looked for it, never who.',
  ]],
  ['Who sees your details', [
    'The shop you order from sees your name, phone number, address, order and notes, and what you ordered there before.',
    'The driver who brings your order sees your name, phone number, address, note and the amount to pay.',
    'Your reviews of a shop are public, with a shortened name. A driver does not see who gave the stars.',
    'We do not sell your details and we show no advertising from others.',
  ]],
  ['When you deliver as a driver', [
    'We keep your name, phone number, email address, vehicle number, photos of your vehicle and driving licence, and what is written on the licence. We use them to check that you may drive for NearCart.',
    'While you are online, the app sends your place about every minute, also when it is in the background. We use it to offer you orders close by and to tell customers when you arrive. When you go offline it stops. We keep only your last place, not your route.',
    'Your photos at the shop and at the door are proof of the delivery. If you press the emergency button, we receive your place.',
    'The shop and the customer of an order see your name, phone number and vehicle.',
  ]],
  ['When you run a shop', [
    'We keep your name, email address, phone number, the details and place of your shop, a photo of the shop, your products, orders and accounts.',
    'Customers see the name, address, phone number, opening hours, products and ratings of the shop.',
  ]],
  ['Companies that work for us', [
    'Google: maps, finding addresses, and bringing messages to Android phones.',
    'Expo: bringing messages to phones.',
    'Cloudinary: storing photos.',
    'Replicate: reading the text on photos of licences, vehicles and shops during the check.',
    'Our email and server companies.',
    'They receive only what they need for this work. Some of them store it outside India.',
  ]],
  ['How long we keep it', [
    'Photos of a delivery and photos you send with a request for help are deleted after about 90 days.',
    'Shops keep their orders for their accounts.',
    'Everything else stays until you delete your account.',
  ]],
  ['Your choices', [
    'You can see and change your details in the app.',
    'Everybody can delete their account in the app, under Account or Profile. Your name, email address, phone number and saved addresses are then removed at once. Shops keep the orders they delivered. When the only owner of a shop deletes their account, the shop closes.',
    'You can switch off messages and the place of your phone in the settings of your phone.',
    'If you are under 18, please order with a parent.',
  ]],
]

const TERMS: Section[] = [
  ['What NearCart does', [
    'NearCart brings you together with shops and drivers near you. When you order, you buy from the shop. The shop is responsible for its goods, prices and bills.',
    'A shop can also let its own drivers deliver.',
  ]],
  ['Ordering', [
    'Your order is a request. It becomes firm when the shop accepts it. A shop can also decline, or offer you less or something else. You then decide.',
    'You can cancel for free until the shop accepts, and later if no driver is found, if the shop takes much too long, or if it was closed when the driver came.',
    'You pay the price you saw when you ordered. No item costs more than its printed MRP. For items you add by photo, the shop names the price and you agree to it first.',
    'The delivery fee depends on the distance and is shown before you order. In heavy rain there can be a surcharge, which is shown too.',
  ]],
  ['Delivery and payment', [
    'You pay the driver at the door. Delivery times are estimates.',
    'Please be reachable at the address and phone number of the order. If nobody takes the order, the driver brings it back.',
    'Whoever often orders and then does not take the order cannot order for a while.',
    'Tobacco, alcohol and medicines that need a prescription are not sold through NearCart. Please buy them at the shop.',
  ]],
  ['If something is wrong', [
    'Report it in the app under "Get help" within 48 hours of the delivery, best with a photo. The shop answers first. If you do not agree, NearCart decides.',
    'Money back comes from the shop directly.',
  ]],
  ['Fair use', [
    'Give true details, and write reviews and messages politely. We can close accounts that cheat, threaten or harass others.',
    'Shops must keep their stock, prices and opening hours right. Drivers must have a valid licence and follow the traffic rules.',
  ]],
  ['The law', [
    'Indian law applies. Your rights as a consumer stay as they are, whatever is written here.',
  ]],
]


function page(title: string, intro: string, sections: Section[], other: { href: string; label: string }): string {
  const contact = `<a href="mailto:${escapeHtml(env.supportEmail)}">${escapeHtml(env.supportEmail)}</a>`
  return `<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | NearCart</title>
<style>
:root { color-scheme: light dark }
body { margin: 0 auto; max-width: 42rem; padding: 1.5rem 1.25rem 3rem; font: 1rem/1.6 system-ui, sans-serif; color: #1f1a17; background: #fff }
h1 { font-size: 1.6rem; line-height: 1.25; margin: 0 0 .5rem }
h2 { font-size: 1.1rem; margin: 2rem 0 .5rem }
ul { margin: 0; padding-left: 1.2rem }
li { margin: .4rem 0 }
a { color: #b4470a }
.small { font-size: .9rem; color: #6b625c }
@media (prefers-color-scheme: dark) { body { color: #f2ede9; background: #171412 } a { color: #ff9d5c } .small { color: #b5aaa2 } }
</style>
</head>
<body>
<h1>${title}</h1>
<p>${escapeHtml(intro)}</p>
${sections.map(([heading, lines]) => `<h2>${escapeHtml(heading)}</h2>\n<ul>\n${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('\n')}\n</ul>`).join('\n')}
<h2>Questions or complaints</h2>
<p>Write to ${contact}. We answer as soon as we can.</p>
<p class="small">Last changed on ${CHANGED}. If something important changes, we tell you in the app. <a href="${other.href}">${other.label}</a></p>
</body>
</html>
`
}

export const legalPages = {
  privacy: () =>
    page('Privacy policy', 'What NearCart knows about you, why, and who sees it.', PRIVACY, { href: 'terms', label: 'Terms' }),
  terms: () =>
    page('Terms', 'The rules for customers, shops and drivers of NearCart.', TERMS, { href: 'privacy', label: 'Privacy policy' }),
}

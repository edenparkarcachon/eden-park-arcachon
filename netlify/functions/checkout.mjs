// Crée une session Stripe Checkout à partir du panier.
//
// Variables d'environnement :
//   STRIPE_SECRET_KEY  clé secrète Stripe (sk_test_… en test, sk_live_… en production)
//   SITE_URL           URL publique du site, ex. https://edenpark-arcachon.fr
//
// Prix, frais de port et disponibilité sont recalculés ici à partir du catalogue et du
// stock : le navigateur n'envoie que les références (produit, couleur, taille, quantité).
// Si un article dépasse le stock disponible, la commande passe en délai « sur commande ».

import { getCatalog, getStock, isBackorder, getSite, backorderDays } from "../lib/catalog.mjs";
import { json } from "../lib/http.mjs";
import { findPromo, evaluatePromo } from "../lib/promos.mjs";
import { getOffers, effectivePrice, isActive, parisDate } from "../lib/pricing.mjs";

const DOMTOM = ["GP", "MQ", "GF", "RE", "YT", "PM", "BL", "MF", "WF", "PF", "NC"];
const MAX_QTY = 10;

// Encode un objet imbriqué au format attendu par l'API Stripe (a[b][0][c]=…)
export function encode(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") encode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out.join("&");
}

function shippingRate(name, amount, min, max, unit = "business_day") {
  return {
    shipping_rate_data: {
      type: "fixed_amount",
      display_name: name,
      fixed_amount: { amount, currency: "eur" },
      tax_behavior: "inclusive",
      delivery_estimate: { minimum: { unit, value: min }, maximum: { unit, value: max } },
    },
  };
}

// Construit les paramètres de la session (exporté pour les tests).
export async function buildSession(payload, siteUrl) {
  const items = Array.isArray(payload.items) ? payload.items.slice(0, 30) : [];
  const zone = ["metro", "domtom", "retrait"].includes(payload.zone) ? payload.zone : "metro";
  const catalog = await getCatalog();
  const site = await getSite();
  const BACKORDER_DAYS = backorderDays(site);
  const offers = await getOffers(catalog); // soldes et promotions en cours

  const lineItems = [];
  const metadata = { mode_livraison: zone };
  let subtotal = 0;
  let backorder = false;
  const promoLines = [];
  for (const [i, it] of items.entries()) {
    const p = catalog.products.find((x) => x.slug === it.slug);
    const qty = Math.min(MAX_QTY, Math.max(1, parseInt(it.qty, 10) || 0));
    if (!p || !p.colors.some((c) => c.name === it.color) || !p.sizes.includes(it.size)) {
      return { error: "Un article du panier n'est plus disponible" };
    }
    const late = isBackorder(await getStock(p.slug), it.color, it.size, qty);
    backorder = backorder || late;
    const eff = effectivePrice(p, offers);
    subtotal += eff.price * qty;
    promoLines.push({ price: eff.price, qty, category: p.category, onSale: !!eff.offer });
    const photo = p.images.find((im) => im.src && !im.placeholder);
    const name = p.name.replace(/[«»]/g, "").replace(/\s+/g, " ").trim();
    lineItems.push({
      quantity: qty,
      price_data: {
        currency: "eur",
        unit_amount: eff.price,
        tax_behavior: "inclusive",
        product_data: {
          name: `${name} – ${it.color}${it.size !== "Taille unique" ? ` – ${it.size}` : ""}${eff.offer ? ` (${eff.offer.label}${eff.offer.percent ? ` -${eff.offer.percent} %` : ""})` : ""}${late ? " (sur commande)" : ""}`,
          images: photo ? [`${siteUrl}/assets/img/${photo.src}`] : undefined,
          metadata: { slug: p.slug, couleur: it.color, taille: it.size },
        },
      },
    });
    // une clé par article : lue par le webhook pour décompter le stock
    metadata[`item_${i}`] = [p.slug, it.color, it.size, qty].join("|").slice(0, 500);
  }
  if (!lineItems.length) return { error: "Panier vide" };

  // Emballage cadeau (option du panier, activable dans Réglages)
  const gift = site.gift || {};
  if (payload.gift && payload.gift.on && gift.enabled) {
    const message = String(payload.gift.message || "").replace(/\s+/g, " ").trim().slice(0, 200);
    metadata.cadeau = "oui";
    if (message) metadata.message_cadeau = message;
    if (gift.price > 0) {
      lineItems.push({ quantity: 1, price_data: { currency: "eur", unit_amount: gift.price, tax_behavior: "inclusive", product_data: { name: "Emballage cadeau" } } });
    }
  }
  // Cadeau offert à partir d'un montant (campagne Réglages) : seuil et éligibilité
  // revérifiés ici, jamais à partir de ce que le navigateur affirme.
  const freeGift = site.free_gift || {};
  if (payload.freeGift && payload.freeGift.color && freeGift.enabled
    && isActive(freeGift, parisDate()) && subtotal >= (freeGift.threshold || 0)) {
    const gp = catalog.products.find((x) => x.slug === freeGift.product);
    if (gp && gp.colors.some((c) => c.name === payload.freeGift.color) && gp.sizes.length) {
      const giftSize = gp.sizes[0];
      const giftPhoto = gp.images.find((im) => im.src && !im.placeholder);
      const giftName = gp.name.replace(/[«»]/g, "").replace(/\s+/g, " ").trim();
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "eur",
          unit_amount: 0,
          tax_behavior: "inclusive",
          product_data: {
            name: `${giftName} – ${payload.freeGift.color} (offert)`,
            images: giftPhoto ? [`${siteUrl}/assets/img/${giftPhoto.src}`] : undefined,
            metadata: { slug: gp.slug, couleur: payload.freeGift.color, taille: giftSize },
          },
        },
      });
      metadata[`item_${items.length}`] = [gp.slug, payload.freeGift.color, giftSize, 1, "offert"].join("|").slice(0, 500);
    }
  }

  metadata.sur_commande = backorder ? "oui" : "non";

  // Code promo : vérifié et calculé ici, jamais par le navigateur
  let discount = 0;
  let freeShipping = false;
  let promoCode = null;
  if (payload.promo) {
    const result = evaluatePromo(await findPromo(payload.promo), promoLines);
    if (result.error) return { error: result.error };
    discount = result.discount;
    freeShipping = result.freeShipping;
    promoCode = result.code;
    metadata.promo_code = promoCode;
    metadata.remise = String(discount);
  }
  const promoLabel = freeShipping ? ` (offerte avec le code ${promoCode})` : "";

  const s = site.shipping;
  const lateLabel = ` – expédition sous ${BACKORDER_DAYS} jours (sur commande)`;
  let shippingOptions;
  let countries;
  if (zone === "retrait") {
    shippingOptions = [backorder
      ? shippingRate(`Retrait en boutique – disponible sous ${BACKORDER_DAYS} jours (sur commande)`, 0, BACKORDER_DAYS - 3, BACKORDER_DAYS, "day")
      : shippingRate("Retrait en boutique – 296 bd de la Plage, Arcachon", 0, 1, 2)];
  } else if (zone === "domtom") {
    shippingOptions = [backorder
      ? shippingRate(`Colissimo – DOM-TOM${promoLabel}${lateLabel}`, freeShipping ? 0 : s.domtom_price, BACKORDER_DAYS + 5, BACKORDER_DAYS + 12, "day")
      : shippingRate(`Colissimo – DOM-TOM${promoLabel}`, freeShipping ? 0 : s.domtom_price, 5, 10)];
    countries = DOMTOM;
  } else {
    // le seuil de livraison offerte s'apprécie après la remise
    const free = freeShipping || subtotal - discount >= s.free_threshold;
    const base = freeShipping ? `Colissimo${promoLabel}` : free ? "Colissimo – offerte" : "Colissimo – France métropolitaine";
    const price = free ? 0 : s.metro_price;
    shippingOptions = [backorder
      ? shippingRate(`${base}${lateLabel}`, price, BACKORDER_DAYS - 3, BACKORDER_DAYS, "day")
      : shippingRate(base, price, 2, 4)];
    countries = ["FR"];
  }

  const message = backorder
    ? `Un ou plusieurs articles sont sur commande : votre commande vous parviendra sous ${BACKORDER_DAYS} jours environ.`
    : zone === "retrait" ? "Nous vous prévenons dès que votre commande est prête à être retirée en boutique." : null;

  const params = {
    mode: "payment",
    locale: "fr",
    line_items: lineItems,
    shipping_options: shippingOptions,
    phone_number_collection: { enabled: true },
    billing_address_collection: "required",
    success_url: `${siteUrl}/merci/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl}/panier/`,
    metadata,
    payment_intent_data: {
      description: `Commande Eden Park Arcachon${backorder ? " (sur commande)" : ""}`,
      metadata: { mode_livraison: zone, sur_commande: metadata.sur_commande },
    },
  };
  if (countries) params.shipping_address_collection = { allowed_countries: countries };
  if (message) params.custom_text = { submit: { message } };
  return { params, backorder, discount, promoCode };
}

export default async (req) => {
  if (req.method !== "POST") return json(405, { error: "Méthode non autorisée" });

  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) return json(503, { demo: true, error: "Paiement non configuré" });

  let payload;
  try {
    payload = await req.json();
  } catch {
    return json(400, { error: "Requête invalide" });
  }

  const siteUrl = (process.env.SITE_URL || (await getSite()).url).replace(/\/$/, "");
  const { params, error, discount, promoCode } = await buildSession(payload, siteUrl);
  if (error) return json(400, { error });

  const stripe = (path, body) => fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: encode(body),
  });

  // Remise : coupon Stripe à usage unique, du montant calculé ci-dessus
  if (discount > 0) {
    const cr = await stripe("coupons", { amount_off: discount, currency: "eur", duration: "once", max_redemptions: 1, name: `Code ${promoCode}` });
    const coupon = await cr.json();
    if (!cr.ok) {
      console.error("Stripe coupon error", coupon.error);
      return json(502, { error: "Le code promo n'a pas pu être appliqué, réessayez dans un instant" });
    }
    params.discounts = [{ coupon: coupon.id }];
  }

  const res = await stripe("checkout/sessions", params);
  const data = await res.json();
  if (!res.ok) {
    console.error("Stripe error", data.error);
    return json(502, { error: "Le service de paiement est momentanément indisponible" });
  }
  return json(200, { url: data.url });
};

export const config = { path: "/api/checkout" };

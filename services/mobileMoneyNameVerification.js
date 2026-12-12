const CHANNELS = [
  { match: /mtn/i, channel: "mtn-gh" },
  { match: /telecel|vodafone/i, channel: "vodafone-gh" },
  { match: /airteltigo|airtel|tigo|^at$/i, channel: "tigo-gh" },
];

function getChannel(providerName) {
  const found = CHANNELS.find((item) => item.match.test(String(providerName || "").trim()));
  return found?.channel || null;
}

async function verifyMobileMoneyWallet({ providerName, accountNumber }) {
  const apiId = process.env.HUBTEL_API_ID;
  const apiKey = process.env.HUBTEL_API_KEY;
  const collectionAccount = process.env.HUBTEL_COLLECTION_ACCOUNT;
  if (!apiId || !apiKey || !collectionAccount) {
    const error = new Error("Mobile Money name verification is not configured yet. Please try again later.");
    error.statusCode = 503;
    error.code = "HUBTEL_NOT_CONFIGURED";
    throw error;
  }

  const channel = getChannel(providerName);
  if (!channel) {
    const error = new Error("This Mobile Money network is not supported for automatic name verification yet.");
    error.statusCode = 400;
    throw error;
  }

  const raw = String(accountNumber || "").replace(/\D/g, "");
  const msisdn = raw.startsWith("233") ? raw : raw.startsWith("0") ? `233${raw.slice(1)}` : "";
  if (!/^233\d{9}$/.test(msisdn)) {
    const error = new Error("Enter a valid Ghanaian Mobile Money number.");
    error.statusCode = 400;
    throw error;
  }

  const url = new URL(`https://rnv.hubtel.com/v2/merchantaccount/merchants/${encodeURIComponent(collectionAccount)}/mobilemoney/verify`);
  url.searchParams.set("channel", channel);
  url.searchParams.set("customerMsisdn", msisdn);

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Basic ${Buffer.from(`${apiId}:${apiKey}`).toString("base64")}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });

  let payload;
  try { payload = await response.json(); }
  catch {
    const error = new Error("The Mobile Money verification provider returned an unreadable response.");
    error.statusCode = 502;
    throw error;
  }

  const data = payload?.data || {};
  if (!response.ok || payload?.responseCode !== "0000" || data.isRegistered !== true || String(data.status || "").toLowerCase() !== "active" || !data.name) {
    const error = new Error(
      response.status === 404 || data.isRegistered === false
        ? "This number is not an active registered Mobile Money wallet. Check the number and network."
        : "We could not confirm the registered Mobile Money account name right now. Please check the details or try again later."
    );
    error.statusCode = response.status >= 400 && response.status < 500 ? 422 : 502;
    error.code = "MOBILE_MONEY_NAME_NOT_CONFIRMED";
    throw error;
  }

  return {
    accountName: String(data.name).trim(),
    accountNumber: `0${msisdn.slice(3)}`,
    channel,
    active: true,
  };
}

module.exports = { verifyMobileMoneyWallet, getChannel };
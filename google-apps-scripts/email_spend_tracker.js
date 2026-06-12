const GH_TOKEN = PropertiesService.getScriptProperties().getProperty('GH_TOKEN')
const GH_OWNER = 'Ovis85'
const GH_REPO  = 'spend-tracker-data'
const GH_PATH  = 'data/transactions.json'

function autoCategory(desc) {
  if (!desc) return 'Other'
  const d = desc.toLowerCase()
  if (/grab|bolt|taxi|bts|mrt|uber|transport|fuel|parking/.test(d))                                          return 'Transport'
  if (/tops|villa|rimping|big.?c|lotus|makro|gourmet|supermarket|fresh mart|grocery/.test(d))                return 'Groceries'
  if (/cafe|coffee|restaurant|sushi|pizza|burger|delivery|foodpanda|lineman|wongnai|eatery|bakery|bistro|kitchen|grill/.test(d)) return 'Eating Out'
  if (/rent|electric|water|utility|internet|true|ais|dtac|mobile|phone bill|top.?up/.test(d))                return 'Housing & Utilities'
  if (/baby|pamper|formula|diaper|nappy|austin/.test(d))                                                      return 'Baby & Family'
  if (/gym|fitness|hospital|clinic|pharmacy|drug|health|doctor|spa|massage|relax/.test(d))                   return 'Health'
  if (/netflix|spotify|apple|google|subscription|claude|openai|cinema|concert|game|entertainment/.test(d))   return 'Entertainment'
  if (/hotel|flight|airbnb|booking|agoda|travel|airline/.test(d))                                            return 'Travel'
  if (/transfer|topup|withdraw|atm|promptpay/.test(d))                                                       return 'Transfers'
  if (/salary|payroll|income|deposit/.test(d))                                                                return 'Income'
  if (/shopee|lazada|amazon|shop|store|mall/.test(d))                                                        return 'Shopping'
  return 'Other'
}

function parseKBankEmail(subject, body) {
  const get = (pattern) => { const m = body.match(pattern); return m ? m[1].trim() : null }

  const dateStr = get(/Transaction Date:\s*(\d{2}\/\d{2}\/\d{4})/)
  const amount  = get(/Amount \(THB\):\s*([\d,]+\.\d{2})/)
  const txnId   = get(/Transaction Number:\s*(\S+)/)

  if (!dateStr || !amount || !txnId) return null

  const [d, m, y] = dateStr.split('/')
  const isoDate = `${y}-${m}-${d}`

  let type, description
  if (subject.includes('Bill Payment')) {
    type = 'Payment'
    const raw = get(/Company Name:\s*(.+)/)
    const acName = raw?.match(/\(A\/C Name:\s*(.+?)\)/i)?.[1]?.trim() || null
    const main = raw?.replace(/\s*\(A\/C Name:.*?\)/i, '').trim()
    const englishPrefix = main?.match(/^([A-Za-z0-9\s\.\-&']+)/)?.[1]?.trim()
    description = acName ? acName
      : (englishPrefix && englishPrefix.length > 2) ? englishPrefix
      : main || raw
  } else if (subject.includes('PromptPay')) {
    type = 'PromptPay'
    description = get(/Received Name:\s*(.+)/)
  } else if (subject.includes('Funds Transfer')) {
    type = 'Transfer'
    description = get(/Account Name:\s*(.+)/)
  } else {
    return null
  }

  return {
    id:          txnId,
    date:        isoDate,
    description: description || type,
    amount:      -parseFloat(amount.replace(/,/g, '')),
    currency:    'THB',
    category:    autoCategory(description || ''),
    source:      'KBank',
  }
}

function loadFromGitHub() {
  const url = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_PATH}`
  const res = UrlFetchApp.fetch(url, {
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json' },
    muteHttpExceptions: true,
  })
  if (res.getResponseCode() === 404) return { transactions: [], sha: null }
  const data = JSON.parse(res.getContentText())

  let content
  if (data.content) {
    content = Utilities.newBlob(Utilities.base64Decode(data.content.replace(/\n/g, ''))).getDataAsString()
  } else {
    // File is too large for the contents API — fetch via the blobs API.
    // Must use application/vnd.github+json and decode the base64 response ourselves;
    // the raw+json variant returns a JSON wrapper, not plain text.
    const blobRes = UrlFetchApp.fetch(
      `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/git/blobs/${data.sha}`,
      {
        headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json' },
        muteHttpExceptions: true,
      }
    )
    const blobData = JSON.parse(blobRes.getContentText())
    content = Utilities.newBlob(Utilities.base64Decode(blobData.content.replace(/\n/g, ''))).getDataAsString()
  }

  const parsed = JSON.parse(content)
  return { transactions: Array.isArray(parsed) ? parsed : [], sha: data.sha }
}

function saveToGitHub(transactions, sha) {
  const url = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_PATH}`
  const content = Utilities.base64Encode(JSON.stringify(transactions, null, 2), Utilities.Charset.UTF_8)
  const body = { message: `KBank sync ${new Date().toISOString().slice(0, 10)}`, content }
  if (sha) body.sha = sha
  UrlFetchApp.fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  })
}

function clearTransactions() {
  const { sha } = loadFromGitHub()
  saveToGitHub([], sha)
  Logger.log('Cleared transactions.json')
}

function syncKBankToSpendTracker() {
  const threads = GmailApp.search('from:KPLUS@kasikornbank.com is:unread subject:"Result of"')
  if (!threads.length) return

  const { transactions, sha } = loadFromGitHub()
  const existingIds = new Set(transactions.map(t => t.id))
  const label = GmailApp.getUserLabelByName('kbank-synced') || GmailApp.createLabel('kbank-synced')

  let added = 0

  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      const txn = parseKBankEmail(message.getSubject(), message.getPlainBody())
      if (txn && !existingIds.has(txn.id)) {
        transactions.push(txn)
        existingIds.add(txn.id)
        added++
      }
    }
  }

  if (added > 0) {
    transactions.sort((a, b) => b.date.localeCompare(a.date))
    saveToGitHub(transactions, sha)
    Logger.log(`Synced ${added} new transactions`)
  }

  for (const thread of threads) {
    thread.addLabel(label)
    thread.markRead()
  }
}

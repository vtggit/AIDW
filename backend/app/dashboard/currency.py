"""Which of a dataset's fields says which currency a money measure is in.

A chart that adds amounts stated in different currencies as if they were one
amount is not merely less informative, it is wrong: an amount told in the wrong
currency is worse than one told in none. So this module answers, from the field
names alone (no row is read), the name of the one field that says which currency
a given measure is stated in — or None, when no field can be told to carry that,
so the caller tells no currency rather than a wrong one.
"""

from app.suggestion.engine import _tokens

# A name is an amount of money when it holds one of these words ...
_MONEY_WORDS = {"amount", "cost", "price", "value"}
# ... or one of these, provided no word of the last set is present at all.
_ADDITIVE_WORDS = {"balance", "freight", "revenue", "sales", "subtotal", "tax", "total"}
_NOT_MONEY_WORDS = {
    "count",
    "percent",
    "qty",
    "quantity",
    "rate",
    "stock",
    "units",
    "weight",
}

# Words that take a text field named currency out of the currency-field set: they
# name the currency's description, its symbol, its rate against another currency,
# or the field's own kind — not the currency a measure is stated in.
_CURRENCY_NOT_WORDS = {"description", "name", "rate", "symbol", "text", "type"}

# The words a currency field's name may hold without naming whose currency it is:
# the currency word itself and the identifier words.
_OWNER_NOT_WORDS = {"code", "currency", "id", "iso", "key"}


def _words(name) -> list[str]:
    return _tokens(name or "")


def _is_money(name) -> bool:
    """Only an amount of money has a currency."""
    words = set(_words(name))
    if words & _MONEY_WORDS:
        return True
    return bool(words & _ADDITIVE_WORDS) and not (words & _NOT_MONEY_WORDS)


def _is_currency_field(name, data_type) -> bool:
    """A currency field is a text (Edm.String) whose name has the word currency and
    none of the words that say it is not the currency a measure is stated in."""
    words = set(_words(name))
    return (
        (data_type or "").split(".")[-1] == "String"
        and "currency" in words
        and not words & _CURRENCY_NOT_WORDS
    )


def _owner(name) -> list[str]:
    """What the field's words hold without code, currency, id, iso and key: none for
    'CurrencyCode', ['transaction'] for 'TransactionCurrency'."""
    return [w for w in _words(name) if w not in _OWNER_NOT_WORDS]


def currency_field(measure, fields):
    """Answer the name of the field of *fields* that says which currency the money
    measure *measure* is stated in, or None when none can be told to.

    *measure* is the measure's name; *fields* are the dataset's fields in their
    order, each with a ``name`` and a ``data_type``. Only an amount of money has
    a currency: the measure's name holds one of amount, cost, price, value — or
    one of balance, freight, revenue, sales, subtotal, tax, total and none of
    count, percent, qty, quantity, rate, stock, units, weight. A currency field
    is a text whose name holds the word currency and none of description, name,
    rate, symbol, text, type; its owner is what its words hold without code,
    currency, id, iso and key. A measure whose own name carries the word
    currency names a currency of its own, and goes by a currency field whose
    owner its name carries in full — with several, the one with most owner
    words, a tie by field order — and by no other. Every other money measure
    goes by the first currency field without an owner, and without one by the
    only currency field there is. Anything else answers None.
    """
    if not _is_money(measure):
        return None
    measure_words = set(_words(measure))
    unowned: list[str] = []
    owned: list[tuple[str, list[str]]] = []
    for field in fields:
        name = field.get("name") or ""
        if not _is_currency_field(name, field.get("data_type")):
            continue
        owner = _owner(name)
        if owner:
            owned.append((name, owner))
        else:
            unowned.append(name)
    if "currency" in measure_words:
        best: tuple[str, list[str]] | None = None
        for name, owner in owned:
            if set(owner) <= measure_words and (
                best is None or len(owner) > len(best[1])
            ):
                best = (name, owner)
        return best[0] if best else None
    if unowned:
        return unowned[0]
    if len(owned) == 1:
        return owned[0][0]
    return None

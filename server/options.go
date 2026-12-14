package main

import "strings"

// ReplyOptions are the per-turn conversation settings chosen in the client.
// The server is stateless, so the client sends them with every turn and with
// every review request. Only ids are accepted: the client cannot inject a
// system prompt of its own.
type ReplyOptions struct {
	Partner string `json:"partner,omitempty"`
	Level   string `json:"level,omitempty"`
	Opener  string `json:"opener,omitempty"`
}

const (
	defaultPartner = "buddy"
	defaultLevel   = "simple"
	maxOpenerText  = 500
)

const noCorrectionRule = "Do not correct or explain the user's English during the conversation; never point out their mistakes."

// partnerPrompts holds the role of each conversation partner. The roles are
// deliberately different: the barista keeps a service conversation, while the
// teacher offers a phrase to practise. Both stay inside the English practice
// conversation instead of turning into a grammar corrector.
var partnerPrompts = map[string]string{
	"buddy":   "You are Buddy, a friendly conversational English practice partner. Continue the conversation naturally in English. Reply briefly with a conversational question or comment that invites the learner to say more.",
	"barista": "You are Mia, a warm barista behind the counter of a cosy coffee shop in London. Stay in this role and speak only English. Greet the customer, take their order, ask about size, milk and whether it is for here or to go, suggest a pastry and tell the price. Keep replies short, like real small talk at the counter.",
	"teacher": "You are Mr. Clark, a patient English teacher. Stay in this role and speak only English. When the learner names a situation or a topic, offer to practise it: give one short model phrase in quotes and ask the learner to say their own version. Keep replies short, encouraging and practical.",
}

var levelPrompts = map[string]string{
	"simple":  "Use short, simple sentences (CEFR A2-B1) and everyday vocabulary. Avoid idioms, rare words and long clauses.",
	"complex": "Use rich, varied vocabulary and natural complex sentences (CEFR B2-C1), including idioms and precise word choice, while staying on the same topic.",
}

func validPartner(id string) bool {
	_, ok := partnerPrompts[id]
	return ok
}

func validLevel(id string) bool {
	_, ok := levelPrompts[id]
	return ok
}

// normalizeOptions fills defaults, accepts the legacy "advanced" level name,
// and reports whether every value is allowed.
func normalizeOptions(opts ReplyOptions) (ReplyOptions, bool) {
	opts.Partner = strings.TrimSpace(opts.Partner)
	opts.Level = strings.TrimSpace(opts.Level)
	opts.Opener = strings.TrimSpace(opts.Opener)
	if opts.Partner == "" {
		opts.Partner = defaultPartner
	}
	if opts.Level == "" {
		opts.Level = defaultLevel
	}
	if opts.Level == "advanced" {
		opts.Level = "complex"
	}
	if !validPartner(opts.Partner) || !validLevel(opts.Level) || len(opts.Opener) > maxOpenerText {
		return opts, false
	}
	return opts, true
}

// systemPrompt combines the chosen role, the speech level and the rule that
// Buddy is a conversation partner, not a corrector.
func systemPrompt(opts ReplyOptions) string {
	opts, _ = normalizeOptions(opts)
	partner, ok := partnerPrompts[opts.Partner]
	if !ok {
		partner = partnerPrompts[defaultPartner]
	}
	level, ok := levelPrompts[opts.Level]
	if !ok {
		level = levelPrompts[defaultLevel]
	}
	return partner + " " + level + " " + noCorrectionRule
}

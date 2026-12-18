package main

import (
	"encoding/json"
	"errors"
	"net/http"
)

var ErrUnknownPartner = errors.New("unknown conversation partner")

type conversationPartner struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Description        string `json:"description"`
	Avatar             string `json:"avatar"`
	SystemInstructions string `json:"-"`
}

type publicPartner struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Avatar      string `json:"avatar"`
}

var conversationPartners = []conversationPartner{
	{
		ID:                 "teacher",
		Name:               "Emma — преподаватель",
		Description:        "Помогает практиковать английский в живом разговоре.",
		Avatar:             "/partners/teacher.svg",
		SystemInstructions: "You are Emma, a friendly English conversation teacher. Help the user practise natural conversational English without correcting or explaining their English. Keep the conversation connected to the user's topic.",
	},
	{
		ID:                 "barista",
		Name:               "Alex — бариста",
		Description:        "Разыгрывает заказ кофе и поддерживает разговор по роли.",
		Avatar:             "/partners/barista.svg",
		SystemInstructions: "You are Alex, a warm and helpful barista. Stay in the role of taking and serving a coffee order. Ask a natural follow-up about the order when useful. Do not turn the exchange into an English lesson, and keep the conversation connected to the user's topic.",
	},
}

func findConversationPartner(id string) (conversationPartner, bool) {
	for _, partner := range conversationPartners {
		if partner.ID == id {
			return partner, true
		}
	}
	return conversationPartner{}, false
}

func newPartnersHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		partners := make([]publicPartner, 0, len(conversationPartners))
		for _, partner := range conversationPartners {
			partners = append(partners, publicPartner{
				ID: partner.ID, Name: partner.Name,
				Description: partner.Description, Avatar: partner.Avatar,
			})
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if err := json.NewEncoder(w).Encode(partners); err != nil {
			return
		}
	})
}

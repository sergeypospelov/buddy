//go:build e2e

package main

import (
	"context"
	"testing"
)

func TestE2EFakeLevelReplies(t *testing.T) {
	histories := [][]DialogueMessage{
		nil,
		{{Role: "user", Text: "I like to practice English"}, {Role: "buddy", Text: "That sounds great!"}},
	}
	for _, history := range histories {
		ai := &e2eFakeAI{}
		simple, err := ai.Reply(context.Background(), history, "I like to practice English", levelSimple, personaBuddy)
		if err != nil {
			t.Fatal(err)
		}
		complex, err := ai.Reply(context.Background(), history, "I like to practice English", levelComplex, personaBuddy)
		if err != nil {
			t.Fatal(err)
		}
		wantSimple := "That sounds great!"
		if len(history) == 2 {
			wantSimple = "I remember your English practice."
		}
		if simple != wantSimple {
			t.Fatalf("simple(history=%d) = %q, want %q", len(history), simple, wantSimple)
		}
		if complex != complexFakeReply {
			t.Fatalf("complex(history=%d) = %q, want %q", len(history), complex, complexFakeReply)
		}
		if simple == complex {
			t.Fatalf("simple and complex replies are identical: %q", simple)
		}
	}
}

func TestE2EFakePersonaReplies(t *testing.T) {
	histories := [][]DialogueMessage{
		nil,
		{{Role: "user", Text: "I like to practice English"}, {Role: "buddy", Text: "That sounds great!"}},
	}
	for _, history := range histories {
		for _, tc := range []struct {
			persona string
			want    string
		}{
			{personaBuddy, "That sounds great!"},
			{personaBarista, baristaFakeReply},
			{personaTeacher, teacherFakeReply},
		} {
			ai := &e2eFakeAI{}
			got, err := ai.Reply(context.Background(), history, "I like to practice English", levelSimple, tc.persona)
			if err != nil {
				t.Fatal(err)
			}
			if tc.persona == personaBuddy && len(history) == 2 {
				tc.want = "I remember your English practice."
			}
			if got != tc.want {
				t.Fatalf("persona=%s history=%d reply=%q want=%q", tc.persona, len(history), got, tc.want)
			}
			if ai.turnPersona() != tc.persona {
				t.Fatalf("turnPersona() = %q, want %q", ai.turnPersona(), tc.persona)
			}
		}
	}
	ai := &e2eFakeAI{}
	barista, _ := ai.Reply(context.Background(), nil, "x", levelComplex, personaBarista)
	teacher, _ := ai.Reply(context.Background(), nil, "x", levelComplex, personaTeacher)
	if barista == teacher || barista != baristaFakeReply || teacher != teacherFakeReply {
		t.Fatalf("barista=%q teacher=%q", barista, teacher)
	}
}

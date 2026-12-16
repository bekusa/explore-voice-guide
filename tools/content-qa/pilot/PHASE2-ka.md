# Content QA — Phase 2 (ჩაწერა იმავე 20 ადგილზე)

თარიღი: 2026-12-16 · შენი „კი“ პანელიდან (2026-12-16 20:54 UTC). ყოველი ადგილი ცალ-ცალკე, ყველა ნაბიჯი პანელზე ჩანდა.
კოდი: `tools/content-qa/apply.ts` (ფილიალი content-qa-work).

## ერთ ეკრანზე

| | რაოდენობა | ადგილები |
|---|---|---|
| ჩაიწერა (FIXED) და ცოცხლად შემოწმდა (/api/guide → HIT, ახალი ტექსტი) | 9 | Düden, Istiklal, Pergamon Acropolis, Prague Castle, Valley of the Kings (Luxor), Abanotubani, Kazbegi NP, Valley of the Kings (ტიბეტი, მხოლოდ ტექსტი), Louvre Palace |
| შეჩერებულია: თავიდან დასაწერი (REGENERATE) | 6 | Hagia Sophia, Library of Celsus, Metekhi, Plitvice, Narikala, Eiffel Tower |
| შეჩერებულია: შენი გადაწყვეტილება (REVIEW) | 5 | Louvre Museum, Florence Cathedral, Pergamon Museum, Sarpi Beach, Palmyra |

რა ჩაიწერა (ფაქტები):
- ტექსტი: 9 გიდი, ყველა ძირითადი გასაღებით; დუბლიკატი გასაღებები გაერთიანდა: `castillo de praga|`, `avenue istiklal|`, Abanotubani-ს 4 გასაღები. ცვლილების დონე: 8 × დონე 2, 1 × დონე 3 (ტიბეტი).
- About (outside/insider_desc) ინგლისურ სიაში: Prague Castle, Istiklal, Valley of the Kings (Luxor).
- ალიასები: 8 ადგილი — 317 ძიების (classification) ჩანაწერი და 362 გიდის ალიას-გასაღები (მხოლოდ ახალი, არსებული არ გადაწერილა). 1 კოლიზია: `valle de los reyes|`-ში სხვა ტექსტია → ხელუხლებელი.
- რუკის პინი შეივსო (2–3 წყარო ემთხვევა): Abanotubani, Kazbegi NP, Louvre Palace.
- საათები: `ძველი ქალაქი|` (CLOSED_TEMPORARILY, 1 Akaki Baqradze St — არასწორი Google დამთხვევა) გასუფთავდა.
- ფული: $0. Max: კვირის ~15%.

რა არ ჩაიწერა და რატომ:
- **ფოტოები — 0**: AZURE_SAS ისევ ძველია (ვადა 2026-11-27, PUT → 403). ახალი SAS საჭიროა (Read+Write, delete-ის გარეშე, კონტეინერი `attractions`).
- **თარგმანები — შეჩერებული** (9 ადგილზე ძველ ინგლისურს იმეორებენ): წაშლამდე საჭიროა თარგმანის გზის შემოწმება = 1 ფასიანი Gemini გამოძახება (ცენტები).
- **სარეზერვო ცხრილები**: `qa_backup_table()` უარს ამბობს (service_role-ს public სქემაში ცხრილის შექმნის უფლება არ აქვს). ამიტომ ყოველი შეცვლილი სტრიქონის სრული ასლი შევინახე `tools/content-qa/pilot/backups/`-ში და qa_findings-ში (აღდგენა = ამ სტრიქონების upsert). Phase 3-ის ტალღებისთვის ფუნქცია უნდა გასწორდეს: `SECURITY DEFINER` (Lovable-ში მიგრაცია).
- ტიბეტის Valley of the Kings: ცარიელი `valley of the kings|` გასაღები ჰომონიმია → არ შემიცვლია.

## გადაწყვეტილებები შენგან (პანელზე ერთ კითხვად)
1. ახალი AZURE_SAS (ფოტოები 20 ადგილზე).
2. `qa_backup_table` → SECURITY DEFINER (Phase 3-ის ტალღებამდე).
3. „კი“ = 6 გიდის თავიდან დაწერა ფაბრიკის მოდელით (Max, ერთი ცდა თითოზე) + თარგმანის გზის 1 ფასიანი შემოწმება და შემდეგ დონე 2–3 თარგმანების წაშლა.

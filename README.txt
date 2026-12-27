CHESS AGAINST STOCKFISH 19

Put it on your GitHub site
1. Unzip. You get one folder named "chess".
2. Open your repository on github.com, press "Add file", then "Upload files".
3. Drag the whole "chess" folder in and press "Commit changes". Every file is under
   GitHub's 25 MB limit for browser uploads; the total is about 82 MB.
4. After a minute or two it opens at  https://YOUR-NAME.github.io/YOUR-REPOSITORY/chess/
Link to it from your main page with:  <a href="chess/">Chess</a>

Try it first: double-click index.html. That runs the light engine only.

Keep the folder together. The full engine is split into engine/full-0.bin to full-3.bin.
Open the game with a link, not inside an <iframe>: a frame limits it to the light engine.

Credits and licence
This page is free software under the GNU GPL v3 (LICENSE.txt), because Stockfish is.
Keep the credit line, LICENSE.txt and your repository public.
  Stockfish 19             https://github.com/official-stockfish/Stockfish   GPL-3.0
  Stockfish.js 19.0.2      https://github.com/nmrugg/stockfish.js            GPL-3.0
  chessground 9.2.1        https://github.com/lichess-org/chessground        GPL-3.0
  chess.js 1.4.0           https://github.com/jhlywa/chess.js                BSD-2-Clause
  Pieces by Colin M.L. Burnett (cburnett set)                                GPL
  Sofia Sans font          https://github.com/lettersoup/Sofia-Sans          OFL-1.1
The engine files are unmodified builds, only compressed, split or stored as text.
